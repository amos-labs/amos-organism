#!/usr/bin/env python3
"""Run the AMOS Qwen3.8-27B stage-zero QLoRA lineage proof.

This is deliberately not a quality-training program. It consumes one immutable
AMOS training contract, verifies every external input, trains only a LoRA
adapter on assistant tokens, and emits receipts needed for a later disposable
vLLM adapter-load proof.
"""

from __future__ import annotations

import argparse
import contextlib
import copy
import hashlib
import json
import math
import os
import random
import re
import sys
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable


CONTRACT_SCHEMA = "amos.qwen-adapter-training-contract"
ACCEPTED_PURPOSES = {
    ("pipeline-and-lineage-proof", 0),
    ("amos-system-competence-sft", 1),
}
DATASET_SCHEMA = "amos.native-qwen-dataset"
IGNORE_INDEX = -100
STAGE_ONE_INITIALIZATION_MODES = {"fresh", "parent"}
# Parent-continuation contracts carry version 2 so this trainer's predecessor image (which only
# accepts version 1) fails closed instead of accepting a parent contract and training fresh.
PARENT_CONTRACT_VERSION = 2
# Observed-evidence exit criteria a parent contract must require; the trainer proves each of them.
PARENT_PROOF_EXIT_CRITERIA = (
    "loadedParentTensorEqualityRequiredBeforeFirstStep",
    "childAdapterMustDifferFromParentProbe",
    "updateStepCountMustBeRecorded",
    "parentAndChildTensorDigestsRecorded",
    "parentFileShaAndLoadedTensorDigestAreDistinctIdentities",
)
SHA256_HEX = re.compile(r"^[a-f0-9]{64}$")
# The trainer substrate supports two pinned upstream model lines. The historical
# Qwen3.8-27B line keeps its exact 27B behavior (enable_thinking=False +
# reasoning_effort="low"); the Qwen4-35B-A3B MoE line renders through its
# chat_template.jinja, which rejects conflicting thinking settings and
# stringified tool-call arguments.
SUPPORTED_MODEL_ARCHITECTURES = {
    "Qwen3_5ForConditionalGeneration",
    "Qwen4MoeForConditionalGeneration",
}
QWEN4_MOE_ARCHITECTURE = "Qwen4MoeForConditionalGeneration"


def resolve_model_class(architecture: Any) -> Any:
    """Resolve the pinned multimodal model class from the contract architecture."""

    if architecture not in SUPPORTED_MODEL_ARCHITECTURES:
        raise ValueError(f"unsupported checkpoint architecture: {architecture!r}")
    from transformers import (
        Qwen3_5ForConditionalGeneration,
        Qwen4MoeForConditionalGeneration,
    )

    return (
        Qwen4MoeForConditionalGeneration
        if architecture == QWEN4_MOE_ARCHITECTURE
        else Qwen3_5ForConditionalGeneration
    )


def is_qwen4_template(tokenizer: Any) -> bool:
    """Detect the Qwen4 chat template by its pinned template source."""

    template = getattr(tokenizer, "chat_template", "") or ""
    if not isinstance(template, str):
        return False
    return "Conflicting thinking settings" in template


def load_pinned_tokenizer(snapshot: Path) -> Any:
    """Load the tokenizer pinned next to the checkpoint.

    Qwen4 canonical checkpoints carry a ``tokenizer-compat`` subfolder whose
    ``tokenizer_config.json`` binds the fast ``TokenizersBackend`` to the pinned
    ``chat_template.jinja``. Loading that subfolder keeps the trainer on the
    pinned template without ``trust_remote_code=True``.
    """

    from transformers import AutoTokenizer

    compat_config = Path(snapshot) / "tokenizer-compat" / "tokenizer_config.json"
    if compat_config.is_file():
        return AutoTokenizer.from_pretrained(
            str(snapshot), subfolder="tokenizer-compat", local_files_only=True
        )
    return AutoTokenizer.from_pretrained(str(snapshot), local_files_only=True)


def build_quantization_config(torch: Any, architecture: Any) -> Any:
    """Build the 4-bit NF4 load config, keeping non-language modules in bfloat16.

    For the Qwen4 MoE architecture, MoE routers (``gate``/``shared_expert_gate``),
    the vision tower, ``lm_head``, and hyper-connections stay in bfloat16; only
    the targeted decoder language linears are loaded in 4-bit.
    """

    from transformers import BitsAndBytesConfig

    skip_modules = None
    if architecture == QWEN4_MOE_ARCHITECTURE:
        skip_modules = [
            "visual",
            "lm_head",
            "gate",
            "shared_expert_gate",
            "attn_hyper_connection",
            "mlp_hyper_connection",
        ]
    return BitsAndBytesConfig(
        load_in_4bit=True,
        bnb_4bit_quant_type="nf4",
        bnb_4bit_use_double_quant=True,
        bnb_4bit_compute_dtype=torch.bfloat16,
        llm_int8_skip_modules=skip_modules,
    )


def build_device_map(torch: Any, model_class: Any, snapshot: Path, architecture: Any) -> dict[str, Any]:
    """Build a single-GPU device_map that honors Qwen4 `_no_placement_params`.

    Qwen4-35B-A3B includes a ~38 GiB hashed N-gram PLE embedding table listed in
    `Qwen4MoePreTrainedModel._no_placement_params`. Passing `device_map={"": 0}`
    forces that table onto GPU 0 and OOMs 96 GiB GPUs, while `device_map="auto"`
    only triggers `_no_placement_params` on multi-GPU hosts. Building the explicit
    single-GPU map with those parameters omitted keeps every transformer/MoE/vision
    weight on GPU 0 while `transformers` leaves the N-gram table on CPU (where
    `Qwen4MoeTextNGramEmbedding.forward` natively looks it up) with zero offload hooks.
    """

    if architecture != QWEN4_MOE_ARCHITECTURE:
        return {"": 0}
    from transformers import AutoConfig

    config = AutoConfig.from_pretrained(snapshot, local_files_only=True)
    with torch.device("meta"):
        meta_model = model_class(config)
    no_placement = tuple(getattr(meta_model, "_no_placement_params", ()) or ())
    if not no_placement:
        del meta_model
        return {"": 0}

    def is_no_placement(name: str) -> bool:
        return any(name == target or name.endswith(f".{target}") for target in no_placement)

    device_map: dict[str, Any] = {}

    def assign(module: Any, prefix: str) -> None:
        has_excluded = any(
            is_no_placement(f"{prefix}.{p_name}" if prefix else p_name)
            for p_name, _ in module.named_parameters()
        )
        if not has_excluded:
            device_map[prefix] = 0
            return
        for child_name, child in module.named_children():
            child_prefix = f"{prefix}.{child_name}" if prefix else child_name
            assign(child, child_prefix)
        for param_name, _ in module.named_parameters(recurse=False):
            full_name = f"{prefix}.{param_name}" if prefix else param_name
            if not is_no_placement(full_name):
                device_map[full_name] = 0
        for buf_name, _ in module.named_buffers(recurse=False):
            full_name = f"{prefix}.{buf_name}" if prefix else buf_name
            device_map[full_name] = 0

    assign(meta_model, "")
    del meta_model
    return device_map or {"": 0}


def prepare_base_model_for_training(
    model: Any,
    architecture: Any,
    use_gradient_checkpointing: bool,
    torch: Any,
    prepare_model_for_kbit_training: Any,
) -> Any:
    """Prepare the quantized base model for LoRA training without fp32-upcasting Qwen4 MoE experts.

    PEFT's `prepare_model_for_kbit_training()` casts every non-`Params4bit` bf16 parameter to
    fp32. On Qwen4-35B-A3B, the 256 MoE experts are stored as 3D `nn.Parameter` tensors
    (~60 GiB in bf16) and the N-gram PLE table is ~38 GiB in bf16; upcasting them to fp32
    doubles memory (+98 GiB) and OOMs 96 GiB GPUs. Keeping frozen Qwen4 base weights in native
    bfloat16 while freezing them and enabling gradient checkpointing preserves exact numerics
    and leaves ~30 GiB VRAM headroom for activations and fp32 LoRA states.
    """

    if architecture != QWEN4_MOE_ARCHITECTURE:
        return prepare_model_for_kbit_training(
            model,
            use_gradient_checkpointing=use_gradient_checkpointing,
        )

    for param in model.parameters():
        param.requires_grad = False

    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    if use_gradient_checkpointing:
        if hasattr(model, "enable_input_require_grads"):
            model.enable_input_require_grads()
        else:
            def _make_inputs_require_grad(_module: Any, _inputs: Any, output: Any) -> None:
                output.requires_grad_(True)

            model.get_input_embeddings().register_forward_hook(_make_inputs_require_grad)

        ckpt_kwargs = {"use_reentrant": False}
        if hasattr(model, "activation_checkpointing_enable"):
            model.activation_checkpointing_enable(activation_checkpointing_kwargs=ckpt_kwargs)
        else:
            model.gradient_checkpointing_enable(gradient_checkpointing_kwargs=ckpt_kwargs)

    return model


def normalize_initialization(contract: dict[str, Any]) -> dict[str, Any]:
    """Normalize-or-reject the serialized initialization block before any model work.

    The JS contract helper defaults omitted parent flags to true and writes a trimmed
    mode/optimizer; the JS full validator returns the hash-bound raw object. This trainer must
    therefore accept those representations but never treat a missing flag as false or route an
    unknown mode to fresh initialization, and it always enforces a single trainable parent.
    """
    raw = contract.get("recipe", {}).get("initialization")
    if raw is None:
        return {"mode": "fresh", "optimizer": "reset", "parent": None}
    if not isinstance(raw, dict):
        raise ValueError("initialization must be an object")
    mode = raw.get("mode")
    mode = mode.strip() if isinstance(mode, str) else mode
    if mode not in STAGE_ONE_INITIALIZATION_MODES:
        raise ValueError(f"unsupported initialization mode: {mode!r}")
    optimizer = raw.get("optimizer")
    optimizer = optimizer.strip() if isinstance(optimizer, str) else optimizer
    if optimizer != "reset":
        raise ValueError('initialization.optimizer must be explicitly "reset"')
    if mode == "fresh":
        if raw.get("parent") is not None:
            raise ValueError("fresh initialization must not carry a parent")
        return {"mode": "fresh", "optimizer": "reset", "parent": None}
    parent = raw.get("parent")
    if not isinstance(parent, dict):
        raise ValueError("parent initialization requires a parent block")
    # Missing flags default to true (never false); an explicit false is rejected.
    if parent.get("loadTrainable", True) is not True:
        raise ValueError("parent.loadTrainable must be true: the parent is loaded trainably")
    if parent.get("stackingForbidden", True) is not True:
        raise ValueError("parent.stackingForbidden must be true: no second adapter is stacked")
    uri = parent.get("adapterUri")
    if not isinstance(uri, str) or not uri.startswith("s3://") or ".." in uri:
        raise ValueError("parent.adapterUri must be a bounded s3:// URI")
    config_sha = _require_sha256(parent.get("adapterConfigSha256"), "parent.adapterConfigSha256")
    weights_sha = _require_sha256(parent.get("adapterWeightsSha256"), "parent.adapterWeightsSha256")
    weights_bytes = parent.get("adapterWeightsBytes")
    if not isinstance(weights_bytes, int) or isinstance(weights_bytes, bool) or weights_bytes <= 0:
        raise ValueError("parent.adapterWeightsBytes must be a positive integer")
    rank = parent.get("rank")
    adapter_rank = contract.get("recipe", {}).get("adapter", {}).get("rank")
    if rank != adapter_rank:
        raise ValueError("parent.rank must equal the child adapter rank")
    contract_id = parent.get("parentContractId")
    if not isinstance(contract_id, str) or not contract_id.strip():
        raise ValueError("parent.parentContractId is required")
    return {
        "mode": "parent",
        "optimizer": "reset",
        "parent": {
            "adapterUri": uri.rstrip("/"),
            "parentContractId": contract_id.strip(),
            "adapterConfigSha256": config_sha,
            "adapterWeightsSha256": weights_sha,
            "adapterWeightsBytes": weights_bytes,
            "rank": rank,
            "loadTrainable": True,
            "stackingForbidden": True,
        },
    }


def _require_sha256(value: Any, label: str) -> str:
    text = value.strip().lower() if isinstance(value, str) else ""
    if not SHA256_HEX.match(text):
        raise ValueError(f"{label} must be a 64-character SHA-256 hex digest")
    return text


def main() -> int:
    args = parse_args()
    work = Path(args.work_dir).resolve()
    work.mkdir(parents=True, exist_ok=True)
    contract = load_json_uri(args.contract, work / "training-contract.json")
    validate_contract(contract)
    output_uri = contract["execution"]["outputUri"]
    try:
        result = run(contract, work, validate_only=args.validate_only)
        write_json(work / "stage0-result.json", result)
        upload_tree(work, output_uri)
        print(json.dumps(result, indent=2, sort_keys=True))
        return 0
    except Exception as error:
        failure = {
            "schema": "amos.qwen-adapter-stage0-failure",
            "version": 1,
            "contractId": contract.get("id"),
            "status": "failed",
            "errorType": type(error).__name__,
            "error": str(error),
            "traceback": traceback.format_exc(),
        }
        write_json(work / "stage0-failure.json", failure)
        with contextlib.suppress(Exception):
            upload_tree(work, output_uri)
        raise


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--contract",
        default=os.environ.get("AMOS_TRAINING_CONTRACT_URI", ""),
        required=not bool(os.environ.get("AMOS_TRAINING_CONTRACT_URI")),
    )
    parser.add_argument("--work-dir", default="/work/stage0")
    parser.add_argument("--validate-only", action="store_true")
    return parser.parse_args()


def run(contract: dict[str, Any], work: Path, *, validate_only: bool) -> dict[str, Any]:
    dataset_root = work / "dataset"
    dataset_root.mkdir(exist_ok=True)
    manifest = load_json_uri(
        join_uri(contract["dataset"]["uri"], "dataset-manifest.json"),
        dataset_root / "dataset-manifest.json",
    )
    validate_dataset(manifest, contract)
    split_rows: dict[str, list[dict[str, Any]]] = {}
    for split in ("training", "validation", "holdout"):
        expected = contract["dataset"][f"{split}File"]
        destination = dataset_root / expected["path"]
        download_uri(join_uri(contract["dataset"]["uri"], expected["path"]), destination)
        verify_file(destination, expected["sha256"], expected["rows"])
        split_rows[split] = read_json_lines(destination)

    preference_rows: list[dict[str, Any]] | None = None
    if contract.get("recipe", {}).get("preferenceOptimization") is not None:
        pref_expected = contract["dataset"]["preferenceTrainingFile"]
        pref_dest = dataset_root / pref_expected["path"]
        download_uri(join_uri(contract["dataset"]["uri"], pref_expected["path"]), pref_dest)
        verify_file(pref_dest, pref_expected["sha256"], pref_expected["rows"])
        preference_rows = read_json_lines(pref_dest)

    lineage = verify_upstream_lineage(contract["base"], cached=work / "upstream-lineage-receipt.json")
    write_json(work / "upstream-lineage-receipt.json", lineage)
    preflight = {
        "schema": "amos.qwen-adapter-stage0-preflight",
        "version": 1,
        "contractId": contract["id"],
        "contractDigest": contract["digest"],
        "datasetDigest": manifest["digest"],
        "checkpointDigest": contract["base"]["checkpointDigest"],
        "rows": {
            **{name: len(rows) for name, rows in split_rows.items()},
            **({"preferenceTraining": len(preference_rows)} if preference_rows is not None else {}),
        },
        "lineageStatus": lineage["status"],
        "torchNativeJitDisabled": contract["execution"]["torchNativeJitDisabled"],
        "status": "passed",
    }
    write_json(work / "preflight-receipt.json", preflight)
    if validate_only:
        return {
            "schema": "amos.qwen-adapter-stage0-result",
            "version": 1,
            "contractId": contract["id"],
            "status": "preflight-passed",
            "qualityClaimAllowed": False,
            "promotionAllowed": False,
            "preflight": preflight,
        }
    return train(contract, split_rows, work, preflight, preference_rows=preference_rows)


def updates_per_epoch(training_rows: int, micro_batch_size: int, accumulation: int) -> int:
    """Completed optimizer updates in one epoch. The loop steps every `accumulation`
    micro-batches AND on the final batch (`batch_index == len(loader)`), so a trailing
    partial accumulation window still produces one flush update."""
    if training_rows <= 0 or micro_batch_size <= 0 or accumulation <= 0:
        raise ValueError("row/batch/accumulation counts must be positive")
    batches = math.ceil(training_rows / micro_batch_size)
    return math.ceil(batches / accumulation)


def plan_development_checkpoints(
    targets: "Any", optimization: dict, training_rows: int
) -> list:
    """Validate the predeclared A0 development-checkpoint schedule against the fixed
    recipe BEFORE any training budget is spent. Each target is a count of completed
    optimizer updates that must be a positive integer, strictly increasing, reachable
    within the planned epochs, and land exactly on an epoch boundary (the diagnostic
    saves whole-epoch checkpoints). Returns [{"optimizerSteps", "epoch"}] in order.
    The schedule is fixed here; it cannot be widened or narrowed after measurement."""
    if not isinstance(targets, list) or not targets:
        raise ValueError("developmentCheckpoints must be a non-empty list")
    per_epoch = updates_per_epoch(
        training_rows, optimization["microBatchSize"], optimization["gradientAccumulationSteps"]
    )
    epochs = optimization["epochs"]
    total = per_epoch * epochs
    boundaries = {per_epoch * k: k for k in range(1, epochs + 1)}
    planned = []
    previous = 0
    for target in targets:
        if isinstance(target, bool) or not isinstance(target, int) or target <= 0:
            raise ValueError("each development checkpoint must be a positive integer of completed optimizer updates")
        if target <= previous:
            raise ValueError("development checkpoints must be strictly increasing and unique")
        if target > total:
            raise ValueError(f"development checkpoint {target} exceeds the {total} planned optimizer updates")
        if target not in boundaries:
            raise ValueError(
                f"development checkpoint {target} does not land on an epoch boundary (per-epoch updates {per_epoch})"
            )
        planned.append({"optimizerSteps": target, "epoch": boundaries[target]})
        previous = target
    return planned


def capture_rng_state(torch: "Any", loader_generator: "Any" = None) -> dict:
    """Snapshot every RNG stream that drives training (python, torch CPU/CUDA, and the
    dataloader shuffle generator) so it can be restored byte-for-byte."""
    state = {"python": random.getstate(), "torch": torch.get_rng_state()}
    if torch.cuda.is_available():
        state["cuda"] = torch.cuda.get_rng_state_all()
    if loader_generator is not None:
        state["loader"] = loader_generator.get_state()
    return state


def restore_rng_state(torch: "Any", state: dict, loader_generator: "Any" = None) -> None:
    random.setstate(state["python"])
    torch.set_rng_state(state["torch"])
    if "cuda" in state and torch.cuda.is_available():
        torch.cuda.set_rng_state_all(state["cuda"])
    if loader_generator is not None and "loader" in state:
        loader_generator.set_state(state["loader"])


@contextlib.contextmanager
def rng_neutral(torch: "Any", loader_generator: "Any" = None):
    """Roll back any randomness consumed inside the block on exit, so a mid-run
    checkpoint save cannot perturb the training RNG stream: a run WITH checkpointing
    draws the same subsequent randomness as a run without it."""
    state = capture_rng_state(torch, loader_generator)
    try:
        yield
    finally:
        restore_rng_state(torch, state, loader_generator)


def _bytetensor_to_hex(torch: "Any", tensor: "Any") -> str:
    return bytes(tensor.contiguous().view(-1).tolist()).hex()


def _hex_to_bytetensor(torch: "Any", hexstr: str) -> "Any":
    return torch.tensor(list(bytes.fromhex(hexstr)), dtype=torch.uint8)


def serialize_rng_state(torch: "Any", state: dict) -> dict:
    """JSON-safe form of an RNG snapshot. Tensor streams become hex; python's state
    tuple is stored as lists (its inner MT tuple round-trips back to a tuple on load)."""
    version, keys, gauss = state["python"]
    out: dict = {
        "python": {"version": version, "keys": list(keys), "gauss": gauss},
        "torch": _bytetensor_to_hex(torch, state["torch"]),
    }
    if "cuda" in state:
        out["cuda"] = [_bytetensor_to_hex(torch, t) for t in state["cuda"]]
    if "loader" in state:
        out["loader"] = _bytetensor_to_hex(torch, state["loader"])
    return out


def deserialize_rng_state(torch: "Any", data: dict) -> dict:
    python = (data["python"]["version"], tuple(data["python"]["keys"]), data["python"]["gauss"])
    state: dict = {"python": python, "torch": _hex_to_bytetensor(torch, data["torch"])}
    if "cuda" in data:
        state["cuda"] = [_hex_to_bytetensor(torch, h) for h in data["cuda"]]
    if "loader" in data:
        state["loader"] = _hex_to_bytetensor(torch, data["loader"])
    return state


def save_rng_state_file(torch: "Any", path: "Path", state: dict) -> None:
    write_json(path, serialize_rng_state(torch, state))


def load_rng_state_file(torch: "Any", path: "Path") -> dict:
    with open(path, "r", encoding="utf-8") as handle:
        return deserialize_rng_state(torch, json.load(handle))


def train(
    contract: dict[str, Any],
    split_rows: dict[str, list[dict[str, Any]]],
    work: Path,
    preflight: dict[str, Any],
    *,
    preference_rows: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if os.environ.get("TORCH_DISABLE_NATIVE_JIT") != "1":
        raise RuntimeError("stage-zero training requires TORCH_DISABLE_NATIVE_JIT=1")

    import torch
    from peft import LoraConfig, PeftModel, get_peft_model, prepare_model_for_kbit_training
    from torch.utils.data import DataLoader, Dataset

    if not torch.cuda.is_available() or torch.cuda.device_count() != 1:
        raise RuntimeError("stage-zero training requires exactly one visible NVIDIA GPU")
    properties = torch.cuda.get_device_properties(0)
    total_gib = properties.total_memory / (1024**3)
    required_gib = contract["execution"]["requireSingleNvidiaGpuWithMinimumMemoryGib"]
    if total_gib < required_gib:
        raise RuntimeError(f"trainer GPU has {total_gib:.1f} GiB; {required_gib} GiB required")

    seed = contract["recipe"]["seed"]
    random.seed(seed)
    torch.manual_seed(seed)
    torch.cuda.manual_seed_all(seed)
    torch.backends.cuda.matmul.allow_tf32 = True

    model_root = work / "base-model"
    snapshot = download_and_verify_checkpoint(contract["base"], model_root)
    tokenizer = load_pinned_tokenizer(snapshot)
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token

    maximum_tokens = contract["recipe"]["optimization"]["maximumSequenceTokens"]
    encoded = {
        split: [encode_example(tokenizer, row, maximum_tokens) for row in rows]
        for split, rows in split_rows.items()
    }
    encoded_preferences = (
        [encode_preference_pair(tokenizer, pair, maximum_tokens) for pair in preference_rows]
        if preference_rows is not None
        else None
    )
    tokenization = tokenization_receipt(encoded, contract)
    write_json(work / "tokenization-receipt.json", tokenization)

    quantization = build_quantization_config(torch, contract["base"]["architecture"])
    model_class = resolve_model_class(contract["base"]["architecture"])
    device_map = build_device_map(torch, model_class, snapshot, contract["base"]["architecture"])
    model = model_class.from_pretrained(
        snapshot,
        local_files_only=True,
        quantization_config=quantization,
        device_map=device_map,
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
    )
    if type(model).__name__ != contract["base"]["architecture"]:
        raise RuntimeError("loaded model class does not match the pinned multimodal checkpoint")
    if not hasattr(model, "model") or not hasattr(model.model, "visual"):
        raise RuntimeError("the complete Qwen multimodal vision tower was not loaded")
    model.config.use_cache = False
    model = prepare_base_model_for_training(
        model,
        contract["base"]["architecture"],
        use_gradient_checkpointing=contract["recipe"]["optimization"][
            "gradientCheckpointing"
        ],
        torch=torch,
        prepare_model_for_kbit_training=prepare_model_for_kbit_training,
    )
    probe = encoded["holdout"][0]
    base_probe_before = logits_digest(model, probe)

    adapter_recipe = contract["recipe"]["adapter"]
    lora = LoraConfig(
        r=adapter_recipe["rank"],
        lora_alpha=adapter_recipe["alpha"],
        lora_dropout=adapter_recipe["dropout"],
        bias=adapter_recipe["bias"],
        target_modules=adapter_recipe["targetModules"],
        task_type="CAUSAL_LM",
    )
    initialization = normalize_initialization(contract)
    if initialization["mode"] == "parent":
        # Continue the verified parent adapter: download+hash-bind its files, then load THAT
        # adapter trainably (is_trainable=True) rather than constructing or stacking a fresh one.
        parent = initialization["parent"]
        parent_dir = download_and_verify_parent_adapter(parent, work / "parent-adapter")
        parent_config = json.loads((parent_dir / "adapter_config.json").read_text(encoding="utf-8"))
        verify_parent_adapter_config(parent_config, adapter_recipe)
        model = PeftModel.from_pretrained(model, parent_dir, is_trainable=True)
        assert_single_trainable_adapter(model)
        # Observed BEFORE any optimizer update, and the expected state derived independently
        # from the hash-verified saved artifact (not copied from the loaded model).
        expected_parent_tensor_sha256 = adapter_tensor_digest(
            expected_parent_tensor_items(parent_dir / "adapter_model.safetensors")
        )
        loaded_initial_tensor_sha256 = adapter_tensor_digest(lora_tensor_items_from_model(model))
        # Stop before building the optimizer or spending training budget on a misloaded parent.
        assert_loaded_parent_matches_expected(loaded_initial_tensor_sha256, expected_parent_tensor_sha256)
    else:
        model = get_peft_model(model, lora)
        expected_parent_tensor_sha256 = None
        loaded_initial_tensor_sha256 = None
    assert_adapter_scope(model)
    parameter_receipt = parameter_receipt_for(model)
    parameter_receipt["initializationMode"] = initialization["mode"]
    write_json(work / "trainable-parameters-receipt.json", parameter_receipt)

    optimization = contract["recipe"]["optimization"]
    loader_generator = torch.Generator().manual_seed(seed)
    loader = DataLoader(
        EncodedDataset(encoded["training"], Dataset),
        batch_size=optimization["microBatchSize"],
        shuffle=True,
        generator=loader_generator,
        collate_fn=lambda batch: collate(batch, tokenizer.pad_token_id, torch),
    )
    # Fixed-before-measurement A0 development-checkpoint schedule (optional). Validated
    # against the recipe so an unreachable or misaligned target is rejected before any
    # training budget is spent; saved rng-neutrally so checkpointing cannot perturb it.
    development_targets = (
        plan_development_checkpoints(
            contract["recipe"]["developmentCheckpoints"], optimization, len(encoded["training"])
        )
        if contract["recipe"].get("developmentCheckpoints")
        else []
    )
    development_by_step = {entry["optimizerSteps"]: entry for entry in development_targets}
    development_checkpoints: list[dict[str, Any]] = []
    optimizer = torch.optim.AdamW(
        (parameter for parameter in model.parameters() if parameter.requires_grad),
        lr=optimization["learningRate"],
        weight_decay=optimization["weightDecay"],
    )
    accumulation = optimization["gradientAccumulationSteps"]
    training_history: list[dict[str, Any]] = []
    completed_optimizer_steps = 0
    optimizer.zero_grad(set_to_none=True)
    model.train()
    for epoch in range(optimization["epochs"]):
        total_loss = 0.0
        batches = 0
        for batch_index, batch in enumerate(loader, start=1):
            batch = {key: value.cuda(non_blocking=True) for key, value in batch.items()}
            output = model(**batch)
            loss = output.loss / accumulation
            loss.backward()
            total_loss += float(output.loss.detach().cpu())
            batches += 1
            if batch_index % accumulation == 0 or batch_index == len(loader):
                optimizer.step()
                completed_optimizer_steps += 1  # counted after the actual step, not per batch
                optimizer.zero_grad(set_to_none=True)
        history_entry: dict[str, Any] = {
            "epoch": epoch + 1,
            "meanLoss": total_loss / max(1, batches),
        }
        if optimization.get("evaluateValidationEveryEpoch"):
            validation = evaluate(model, encoded["validation"], tokenizer.pad_token_id, torch)
            if not math.isfinite(validation["meanLoss"]):
                raise RuntimeError(f"validation loss became non-finite after epoch {epoch + 1}")
            history_entry["validation"] = validation
            model.train()
        training_history.append(history_entry)

        scheduled = development_by_step.get(completed_optimizer_steps)
        if scheduled is not None:
            # Persist the RNG position AS OF this checkpoint step (captured before the save
            # touches anything) so a later eval resumes reproducibly, then restore it so the
            # remaining epochs draw identically to a no-checkpoint run.
            rng_at_checkpoint = capture_rng_state(torch, loader_generator)
            try:
                checkpoint_dir = work / f"checkpoint-step-{completed_optimizer_steps}"
                model.save_pretrained(checkpoint_dir, safe_serialization=True)
                save_rng_state_file(torch, checkpoint_dir / "rng-state.json", rng_at_checkpoint)
                development_checkpoints.append({
                    "epoch": scheduled["epoch"],
                    "optimizerSteps": completed_optimizer_steps,
                    "adapterSha256": file_sha256(checkpoint_dir / "adapter_model.safetensors"),
                    "adapterTensorSha256": adapter_tensor_digest(lora_tensor_items_from_model(model)),
                    "files": digest_tree(checkpoint_dir),
                })
            finally:
                restore_rng_state(torch, rng_at_checkpoint, loader_generator)

    if len(development_checkpoints) != len(development_targets):
        saved = {entry["optimizerSteps"] for entry in development_checkpoints}
        missing = [entry["optimizerSteps"] for entry in development_targets if entry["optimizerSteps"] not in saved]
        raise RuntimeError(f"scheduled development checkpoints were not all saved: missing {missing}")
    if development_checkpoints:
        write_json(work / "development-checkpoints-manifest.json", {
            "schema": "amos.development-checkpoints-manifest.v1",
            "seed": seed,
            "trainingContractSha256": contract["digest"],
            "checkpoints": development_checkpoints,
        })

    preference_history: list[dict[str, Any]] | None = None
    preference_spec = contract["recipe"].get("preferenceOptimization")
    if preference_spec is not None and encoded_preferences:
        preference_history, dpo_steps = run_anchored_dpo_stage(
            model=model,
            encoded_pairs=encoded_preferences,
            preference_spec=preference_spec,
            weight_decay=optimization["weightDecay"],
            seed=seed,
            torch=torch,
        )
        completed_optimizer_steps += dpo_steps

    metrics = {
        split: evaluate(model, values, tokenizer.pad_token_id, torch)
        for split, values in encoded.items()
    }
    minimum_accuracy = contract["exitCriteria"]["minimumSupervisedTokenAccuracy"]
    if metrics["training"]["supervisedTokenAccuracy"] < minimum_accuracy:
        raise RuntimeError(
            f"stage-{contract['recipe']['stage']} training did not meet supervised token accuracy: "
            f"{metrics['training']['supervisedTokenAccuracy']:.6f} < {minimum_accuracy:.6f}"
        )
    if contract["exitCriteria"].get("validationLossMustBeFinite") and not math.isfinite(metrics["validation"]["meanLoss"]):
        raise RuntimeError("validation loss is not finite")

    adapter_probe_before_save = logits_digest(model, probe)
    if adapter_probe_before_save == base_probe_before:
        raise RuntimeError("trained adapter did not change the fixed probe")
    adapter_root = work / "adapter"
    model.save_pretrained(adapter_root, safe_serialization=True)
    tokenizer.save_pretrained(adapter_root)
    adapter_files = digest_tree(adapter_root)

    # Final child adapter state, observed while the adapter is still attached (parent mode only).
    final_tensor_sha256 = (
        adapter_tensor_digest(lora_tensor_items_from_model(model))
        if initialization["mode"] == "parent"
        else None
    )

    base = model.unload()
    base_probe_after = logits_digest(base, probe)
    if base_probe_after != base_probe_before:
        raise RuntimeError("base probe changed after adapter training and unload")
    reloaded = PeftModel.from_pretrained(base, adapter_root, is_trainable=False)
    adapter_probe_after_reload = logits_digest(reloaded, probe)
    if adapter_probe_after_reload != adapter_probe_before_save:
        raise RuntimeError("reloaded adapter probe does not match the saved adapter")

    parent_update_receipt = None
    if initialization["mode"] == "parent":
        parent = initialization["parent"]
        # Digest the actual freshly reloaded child adapter (is_trainable=False), proving the saved
        # artifact reloads to the final trained state — a byte-level check, not only a logit probe.
        reloaded_tensor_sha256 = adapter_tensor_digest(lora_tensor_items_from_model(reloaded))
        parent_update_receipt = {
            "protocolVersion": PARENT_TENSOR_DIGEST_PROTOCOL,
            "parentWeightSha256": parent["adapterWeightsSha256"],
            "parentConfigSha256": parent["adapterConfigSha256"],
            "trainingContractSha256": contract["digest"],
            "childWeightSha256": file_sha256(adapter_root / "adapter_model.safetensors"),
            "expectedParentTensorSha256": expected_parent_tensor_sha256,
            "loadedInitialTensorSha256": loaded_initial_tensor_sha256,
            "finalTensorSha256": final_tensor_sha256,
            "reloadedTensorSha256": reloaded_tensor_sha256,
            "optimizerUpdates": completed_optimizer_steps,
            "optimizer": initialization["optimizer"],
            # Base preservation here is a frozen-base scope + fixed-probe check (see probes below),
            # not a full byte-for-byte comparison of every base tensor.
            "baseUnchanged": base_probe_after == base_probe_before,
            "savedReloadExact": adapter_probe_after_reload == adapter_probe_before_save,
            "baseEvidenceScope": "frozen-adapter-scope-and-fixed-logit-probe",
        }
        # Producer self-check: a copied/misloaded parent or zero updates cannot pass. The parent
        # status stays pending; the parent-aware verifier validates this evidence before removing
        # any outstanding criterion.
        assert_parent_update_receipt(parent_update_receipt)

    report = {
        "schema": "amos.qwen-adapter-stage0-result",
        "version": 1,
        "contractId": contract["id"],
        "contractDigest": contract["digest"],
        "stage": contract["recipe"]["stage"],
        "purpose": contract["purpose"],
        # Parent continuations must NOT report the fresh lineage status: the existing vLLM
        # verifier accepts that status and then empties remainingExitCriteria, which would erase
        # the still-unproven parent obligations. A distinct status makes the verifier fail closed
        # until the observed parent tensor/update receipts land.
        "status": stage_one_result_status(initialization["mode"]),
        "qualityClaimAllowed": False,
        "promotionAllowed": False,
        "hardware": {
            "gpu": properties.name,
            "memoryGib": round(total_gib, 3),
            "torch": torch.__version__,
            "cuda": torch.version.cuda,
        },
        "preflight": preflight,
        "tokenization": tokenization,
        "parameters": parameter_receipt,
        "multimodalBase": {
            "architecture": type(base).__name__,
            "visionTowerPresent": hasattr(base, "model") and hasattr(base.model, "visual"),
            "visionAdapterParameters": parameter_receipt["visionAdapterParameters"],
            "status": "complete-base-preserved-frozen",
        },
        "trainingHistory": training_history,
        **({"preferenceHistory": preference_history} if preference_history is not None else {}),
        "metrics": metrics,
        "probes": {
            "baseBefore": base_probe_before,
            "baseAfterAdapterUnload": base_probe_after,
            "baseBitwiseUnchanged": base_probe_before == base_probe_after,
            "adapterBeforeSave": adapter_probe_before_save,
            "adapterAfterReload": adapter_probe_after_reload,
            "adapterReloadExact": adapter_probe_before_save == adapter_probe_after_reload,
        },
        "adapterFiles": adapter_files,
        "parentInitializationReceipt": parent_update_receipt,
        "remainingExitCriteria": stage_one_remaining_exit_criteria(initialization["mode"]),
    }
    report["digest"] = digest_value(report)
    return report


_ALLOWED_ROLES = ("system", "user", "assistant", "tool")


def encode_example(tokenizer: Any, row: dict[str, Any], maximum_tokens: int) -> dict[str, Any]:
    messages = row.get("messages")
    # An SFT row is one or more MASKED context turns followed by exactly one
    # supervised assistant target (the final message). The legacy
    # [system, user, assistant] shape is the three-message special case of this
    # rule and is encoded byte-identically. Tool-trace rows carry intermediate
    # assistant/tool turns (a failed call, its error, a tool result) as masked
    # context so the model is supervised only on the final corrected call or
    # checked answer, never on a rejected call.
    if not isinstance(messages, list) or len(messages) < 2:
        raise ValueError("each SFT row needs at least one context turn and a final assistant target")
    roles = [message.get("role") for message in messages]
    if any(role not in _ALLOWED_ROLES for role in roles):
        raise ValueError(f"each SFT row message role must be one of {_ALLOWED_ROLES}")
    if roles[-1] != "assistant":
        raise ValueError("the final SFT row message must be the supervised assistant target")
    # Only tokens after the prompt (every message except the final assistant
    # target) are supervised; row.tools, when present, is forwarded to the same
    # pinned chat template for both the prompt and the full render.
    tools = row.get("tools")
    prompt_ids = _chat_template_input_ids(
        tokenizer,
        messages[:-1],
        add_generation_prompt=True,
        tools=tools,
        row=row,
    )
    full_ids = _chat_template_input_ids(
        tokenizer,
        messages,
        add_generation_prompt=False,
        tools=tools,
        row=row,
    )
    if full_ids[: len(prompt_ids)] != prompt_ids:
        raise ValueError("assistant-token loss boundary is not a prefix of the full chat template")
    if len(full_ids) > maximum_tokens:
        raise ValueError(f"stage-zero example exceeds {maximum_tokens} tokens")
    if len(full_ids) == len(prompt_ids):
        raise ValueError("stage-zero example has no supervised assistant tokens")
    labels = [IGNORE_INDEX] * len(prompt_ids) + full_ids[len(prompt_ids) :]
    return {
        "input_ids": full_ids,
        "attention_mask": [1] * len(full_ids),
        "labels": labels,
        "metadata": row.get("metadata", {}),
    }


def encode_preference_pair(
    tokenizer: Any, pair: dict[str, Any], maximum_tokens: int
) -> dict[str, Any]:
    """Encode a {prompt, chosen, rejected} preference row with assistant-only supervision."""
    prompt = pair.get("prompt")
    chosen = pair.get("chosen")
    rejected = pair.get("rejected")
    if not isinstance(prompt, list) or not prompt:
        raise ValueError("each preference pair requires a non-empty prompt message list")
    if not isinstance(chosen, list) or len(chosen) != 1 or chosen[0].get("role") != "assistant":
        raise ValueError("each preference pair requires a single chosen assistant turn")
    if not isinstance(rejected, list) or len(rejected) != 1 or rejected[0].get("role") != "assistant":
        raise ValueError("each preference pair requires a single rejected assistant turn")
    if chosen[0].get("content") == rejected[0].get("content"):
        raise ValueError("preference pair chosen and rejected assistant content must differ")
    meta = pair.get("metadata", {})
    chosen_enc = encode_example(
        tokenizer, {"messages": [*prompt, *chosen], "metadata": meta}, maximum_tokens
    )
    rejected_enc = encode_example(
        tokenizer, {"messages": [*prompt, *rejected], "metadata": meta}, maximum_tokens
    )
    return {"chosen": chosen_enc, "rejected": rejected_enc, "metadata": meta}


def sequence_logprob_and_nll(logits: Any, labels: Any, torch: Any) -> tuple[Any, Any, int]:
    """Sum of log-probabilities and mean NLL over supervised assistant tokens only."""
    shifted_logits = logits[:, :-1, :].float()
    shifted_labels = labels[:, 1:]
    mask = shifted_labels != IGNORE_INDEX
    token_count = int(mask.sum().detach().cpu())
    if token_count <= 0:
        raise ValueError("preference sequence has zero supervised assistant tokens")
    safe_labels = shifted_labels.masked_fill(~mask, 0)
    log_probs = torch.nn.functional.log_softmax(shifted_logits, dim=-1)
    token_logps = log_probs.gather(-1, safe_labels.unsqueeze(-1)).squeeze(-1)
    sum_logp = (token_logps * mask.float()).sum(dim=-1).squeeze(0)
    mean_nll = -sum_logp / float(token_count)
    return sum_logp, mean_nll, token_count


def anchored_dpo_pair_gradients(
    chosen_logp: float,
    rejected_logp: float,
    ref_chosen_logp: float,
    ref_rejected_logp: float,
    chosen_tokens: int,
    beta: float,
    anchor_weight: float,
    rejected_tokens: int = 1,
    length_normalized: bool = False,
) -> tuple[float, float, float, float]:
    """Exact scalar partial derivatives (dJ/ds_w, dJ/ds_l), DPO loss, and reward margin.

    When ``length_normalized`` is False (default):
      J(s_w, s_l) = -log(sigmoid(beta * ((s_w - ref_w) - (s_l - ref_l)))) - anchor * (s_w / T_w)
    When ``length_normalized`` is True (eliminates DPO length/verbosity bias):
      J(s_w, s_l) = -log(sigmoid(beta * ((s_w - ref_w)/T_w - (s_l - ref_l)/T_l))) - anchor * (s_w / T_w)
    Computing the two backward passes sequentially bounds peak GPU VRAM to a single sequence
    while producing gradients identical to a joint two-sequence graph.
    """
    t_w = max(1, chosen_tokens)
    t_l = max(1, rejected_tokens)
    if length_normalized:
        margin = beta * (((chosen_logp - ref_chosen_logp) / t_w) - ((rejected_logp - ref_rejected_logp) / t_l))
    else:
        margin = beta * ((chosen_logp - ref_chosen_logp) - (rejected_logp - ref_rejected_logp))
    # Numerically stable sigmoid and softplus(-margin) = -log(sigmoid(margin))
    if margin >= 0:
        z = math.exp(-margin)
        sig = 1.0 / (1.0 + z)
        dpo_loss = math.log1p(z)
    else:
        z = math.exp(margin)
        sig = z / (1.0 + z)
        dpo_loss = -margin + math.log1p(z)
    one_minus_sig = 1.0 - sig
    if length_normalized:
        grad_chosen = (-beta * one_minus_sig - anchor_weight) / t_w
        grad_rejected = (beta * one_minus_sig) / t_l
    else:
        grad_chosen = -beta * one_minus_sig - (anchor_weight / t_w)
        grad_rejected = beta * one_minus_sig
    return grad_chosen, grad_rejected, dpo_loss, margin


def run_anchored_dpo_stage(
    *,
    model: Any,
    encoded_pairs: list[dict[str, Any]],
    preference_spec: dict[str, Any],
    weight_decay: float,
    seed: int,
    torch: Any,
) -> tuple[list[dict[str, Any]], int]:
    """Run post-SFT NLL-anchored DPO using precomputed post-SFT reference log-probabilities."""
    device = torch.device("cuda:0") if torch.cuda.is_available() else next(model.parameters()).device
    # Disable LoRA dropout during DPO (TRL standard) so pi_theta == pi_ref at step 0
    # and sequential single-sequence gradient accumulation is exact.
    saved_dropouts: list[tuple[Any, float]] = []
    for module in model.modules():
        if isinstance(module, torch.nn.Dropout) and module.p > 0:
            saved_dropouts.append((module, float(module.p)))
            module.p = 0.0

    def _to_batch(enc: dict[str, Any]) -> dict[str, Any]:
        return {
            "input_ids": torch.tensor([enc["input_ids"]], dtype=torch.long, device=device),
            "attention_mask": torch.tensor([enc["attention_mask"]], dtype=torch.long, device=device),
            "labels": torch.tensor([enc["labels"]], dtype=torch.long, device=device),
        }

    try:
        model.eval()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        ref_logps: list[tuple[float, float]] = []
        with torch.no_grad():
            for pair in encoded_pairs:
                c_batch = _to_batch(pair["chosen"])
                r_batch = _to_batch(pair["rejected"])
                c_out = model(input_ids=c_batch["input_ids"], attention_mask=c_batch["attention_mask"])
                c_lp, _, _ = sequence_logprob_and_nll(c_out.logits, c_batch["labels"], torch)
                r_out = model(input_ids=r_batch["input_ids"], attention_mask=r_batch["attention_mask"])
                r_lp, _, _ = sequence_logprob_and_nll(r_out.logits, r_batch["labels"], torch)
                ref_logps.append((float(c_lp.detach().cpu()), float(r_lp.detach().cpu())))

        optimizer = torch.optim.AdamW(
            (parameter for parameter in model.parameters() if parameter.requires_grad),
            lr=preference_spec["learningRate"],
            weight_decay=weight_decay,
        )
        accumulation = preference_spec["gradientAccumulationSteps"]
        beta = float(preference_spec["beta"])
        anchor_weight = float(preference_spec["anchorWeight"])
        length_normalized = bool(preference_spec.get("lengthNormalized", False))
        epochs = int(preference_spec["epochs"])
        rng = random.Random(seed + 10_007)
        history: list[dict[str, Any]] = []
        completed_steps = 0
        optimizer.zero_grad(set_to_none=True)
        model.train()

        for epoch in range(epochs):
            indices = list(range(len(encoded_pairs)))
            rng.shuffle(indices)
            dpo_losses: list[float] = []
            anchor_losses: list[float] = []
            margins: list[float] = []
            wins = 0
            for step_idx, pair_idx in enumerate(indices, start=1):
                pair = encoded_pairs[pair_idx]
                ref_c, ref_r = ref_logps[pair_idx]
                c_batch = _to_batch(pair["chosen"])
                r_batch = _to_batch(pair["rejected"])

                with torch.no_grad():
                    r_out_ng = model(input_ids=r_batch["input_ids"], attention_mask=r_batch["attention_mask"])
                    r_lp_ng, _, r_tokens = sequence_logprob_and_nll(r_out_ng.logits, r_batch["labels"], torch)
                    r_val = float(r_lp_ng.detach().cpu())

                c_out = model(input_ids=c_batch["input_ids"], attention_mask=c_batch["attention_mask"])
                c_lp, c_nll, c_tokens = sequence_logprob_and_nll(c_out.logits, c_batch["labels"], torch)
                c_val = float(c_lp.detach().cpu())
                anchor_val = float(c_nll.detach().cpu())

                grad_c, grad_r, dpo_loss, margin = anchored_dpo_pair_gradients(
                    chosen_logp=c_val,
                    rejected_logp=r_val,
                    ref_chosen_logp=ref_c,
                    ref_rejected_logp=ref_r,
                    chosen_tokens=c_tokens,
                    beta=beta,
                    anchor_weight=anchor_weight,
                    rejected_tokens=r_tokens,
                    length_normalized=length_normalized,
                )
                ((grad_c / accumulation) * c_lp).backward()
                del c_out, c_lp, c_nll

                r_out = model(input_ids=r_batch["input_ids"], attention_mask=r_batch["attention_mask"])
                r_lp, _, _ = sequence_logprob_and_nll(r_out.logits, r_batch["labels"], torch)
                ((grad_r / accumulation) * r_lp).backward()
                del r_out, r_lp

                dpo_losses.append(dpo_loss)
                anchor_losses.append(anchor_val)
                margins.append(margin)
                if margin > 0:
                    wins += 1

                if step_idx % accumulation == 0 or step_idx == len(indices):
                    torch.nn.utils.clip_grad_norm_(
                        [p for p in model.parameters() if p.requires_grad], max_norm=1.0
                    )
                    optimizer.step()
                    completed_steps += 1
                    optimizer.zero_grad(set_to_none=True)

            history.append({
                "epoch": epoch + 1,
                "pairs": len(indices),
                "meanDpoLoss": sum(dpo_losses) / max(1, len(dpo_losses)),
                "meanAnchorNll": sum(anchor_losses) / max(1, len(anchor_losses)),
                "meanRewardMargin": sum(margins) / max(1, len(margins)),
                "rewardAccuracy": wins / max(1, len(indices)),
            })
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        return history, completed_steps
    finally:
        for module, prob in saved_dropouts:
            module.p = prob


def _is_qwen4_architecture(tokenizer: Any) -> bool:
    """True when the pinned tokenizer is the Qwen4 chat template.

    Qwen4's ``chat_template.jinja`` raises "Conflicting thinking settings:
    enable_thinking=false with reasoning_effort=low." so the trainer detects the
    template by its source and renders Qwen4 rows with reasoning_effort="off".
    """

    template = getattr(tokenizer, "chat_template", "") or ""
    if not isinstance(template, str):
        return False
    return "Conflicting thinking settings" in template


def _normalize_chat_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deep-copy messages and parse stringified tool-call arguments.

    Qwen4's ``chat_template.jinja`` throws when ``tool_calls[].function.arguments``
    is a JSON string instead of a dict, so each stringified ``arguments`` is
    parsed into a dict before rendering. Tool-free rows pass through untouched.
    """

    normalized = copy.deepcopy(messages)
    for message in normalized:
        if not isinstance(message, dict):
            continue
        tool_calls = message.get("tool_calls")
        if not isinstance(tool_calls, list):
            continue
        for tool_call in tool_calls:
            if not isinstance(tool_call, dict):
                continue
            function = tool_call.get("function")
            if not isinstance(function, dict):
                continue
            arguments = function.get("arguments")
            if isinstance(arguments, str):
                try:
                    function["arguments"] = json.loads(arguments)
                except (ValueError, TypeError):
                    pass
    return normalized


def _thinking_kwargs(tokenizer: Any, row: dict[str, Any] | None) -> dict[str, Any]:
    """Pick the enable_thinking/reasoning_effort pair for the pinned template.

    A row that explicitly requests thinking (metadata.enableThinking is True with
    a recognized metadata.reasoningEffort) is honored; otherwise Qwen4 rows render
    with reasoning_effort="off" and non-Qwen4 rows keep the historical low setting.
    """

    metadata = (row or {}).get("metadata", {}) if isinstance(row, dict) else {}
    requested_effort = metadata.get("reasoningEffort")
    if metadata.get("enableThinking") is True and requested_effort in ("low", "high", "xhigh"):
        return {"enable_thinking": True, "reasoning_effort": requested_effort}
    if _is_qwen4_architecture(tokenizer):
        return {"enable_thinking": False, "reasoning_effort": "off"}
    return {"enable_thinking": False, "reasoning_effort": "low"}


def _chat_template_input_ids(
    tokenizer: Any,
    messages: list[dict[str, Any]],
    *,
    add_generation_prompt: bool,
    tools: Any = None,
    row: dict[str, Any] | None = None,
) -> list[int]:
    """Normalize Transformers 4.x lists and 5.x BatchEncoding results."""

    template_kwargs: dict[str, Any] = dict(
        tokenize=True,
        add_generation_prompt=add_generation_prompt,
        **_thinking_kwargs(tokenizer, row),
    )
    # Only pass tools when the row carries them so tool-free rows render exactly
    # as before (no implicit tools=None keyword to the pinned template).
    if tools is not None:
        template_kwargs["tools"] = tools
    rendered = tokenizer.apply_chat_template(
        _normalize_chat_messages(messages),
        **template_kwargs,
    )
    if isinstance(rendered, Mapping):
        rendered = rendered.get("input_ids")
    if (
        not isinstance(rendered, (list, tuple))
        or not rendered
        or any(not isinstance(token, int) for token in rendered)
    ):
        raise ValueError("chat template did not return one flat input_ids sequence")
    return list(rendered)


def tokenization_receipt(
    encoded: dict[str, list[dict[str, Any]]], contract: dict[str, Any]
) -> dict[str, Any]:
    split_receipts = {}
    for split, rows in encoded.items():
        supervised = sum(
            1 for row in rows for token in row["labels"] if token != IGNORE_INDEX
        )
        masked = sum(1 for row in rows for token in row["labels"] if token == IGNORE_INDEX)
        if supervised <= 0 or masked <= 0:
            raise ValueError(f"{split} must contain masked prompts and supervised assistant tokens")
        split_receipts[split] = {
            "rows": len(rows),
            "maskedPromptTokens": masked,
            "supervisedAssistantTokens": supervised,
            "maximumTokens": max(len(row["input_ids"]) for row in rows),
        }
    receipt = {
        "schema": "amos.qwen-stage0-tokenization-receipt",
        "version": 1,
        "contractId": contract["id"],
        "loss": "assistant-tokens-only",
        "chatTemplateThinking": "disabled-empty-visible-think-block",
        "splits": split_receipts,
        "status": "passed",
    }
    receipt["digest"] = digest_value(receipt)
    return receipt


def collate(batch: list[dict[str, Any]], pad_token_id: int, torch: Any) -> dict[str, Any]:
    maximum = max(len(row["input_ids"]) for row in batch)
    output = {"input_ids": [], "attention_mask": [], "labels": []}
    for row in batch:
        padding = maximum - len(row["input_ids"])
        output["input_ids"].append(row["input_ids"] + [pad_token_id] * padding)
        output["attention_mask"].append(row["attention_mask"] + [0] * padding)
        output["labels"].append(row["labels"] + [IGNORE_INDEX] * padding)
    return {key: torch.tensor(value, dtype=torch.long) for key, value in output.items()}


def EncodedDataset(rows: list[dict[str, Any]], dataset_base: type) -> Any:
    class Values(dataset_base):
        def __len__(self) -> int:
            return len(rows)

        def __getitem__(self, index: int) -> dict[str, Any]:
            return rows[index]

    return Values()


def evaluate(model: Any, rows: list[dict[str, Any]], pad_token_id: int, torch: Any) -> dict[str, Any]:
    model.eval()
    loader = torch.utils.data.DataLoader(
        EncodedDataset(rows, torch.utils.data.Dataset),
        batch_size=1,
        shuffle=False,
        collate_fn=lambda batch: collate(batch, pad_token_id, torch),
    )
    correct = 0
    total = 0
    losses = []
    with torch.no_grad():
        for batch in loader:
            batch = {key: value.cuda(non_blocking=True) for key, value in batch.items()}
            output = model(**batch)
            losses.append(float(output.loss.detach().cpu()))
            shifted_logits = output.logits[:, :-1, :]
            shifted_labels = batch["labels"][:, 1:]
            mask = shifted_labels != IGNORE_INDEX
            predictions = shifted_logits.argmax(dim=-1)
            correct += int(((predictions == shifted_labels) & mask).sum().detach().cpu())
            total += int(mask.sum().detach().cpu())
    return {
        "meanLoss": sum(losses) / max(1, len(losses)),
        "supervisedTokens": total,
        "supervisedTokenAccuracy": correct / max(1, total),
    }


def logits_digest(model: Any, encoded: dict[str, Any]) -> str:
    import torch

    model.eval()
    device = torch.device("cuda:0") if torch.cuda.is_available() else next(model.parameters()).device
    input_ids = torch.tensor([encoded["input_ids"]], dtype=torch.long, device=device)
    attention_mask = torch.tensor(
        [encoded["attention_mask"]], dtype=torch.long, device=device
    )
    with torch.no_grad():
        logits = model(
            input_ids=input_ids,
            attention_mask=attention_mask,
            logits_to_keep=1,
        ).logits.detach().contiguous().cpu()
    return hashlib.sha256(logits.view(torch.uint8).numpy().tobytes()).hexdigest()


def assert_adapter_scope(model: Any) -> None:
    names = [name for name, parameter in model.named_parameters() if parameter.requires_grad]
    if not names:
        raise RuntimeError("adapter created no trainable parameters")
    # The vision tower, MTP head, MoE routers, and hyper-connections must stay
    # frozen: reject any trainable parameter that names them.
    forbidden_patterns = (
        ".visual.",
        "visual.",
        ".mtp.",
        "mtp.",
        ".mlp.gate.",
        ".shared_expert_gate.",
    )
    forbidden = [name for name in names if any(pattern in name for pattern in forbidden_patterns)]
    if forbidden:
        raise RuntimeError(f"stage-zero adapter targeted non-language weights: {forbidden[:5]}")
    if any("lora_" not in name for name in names):
        raise RuntimeError("stage-zero found trainable parameters outside LoRA adapters")


def parameter_receipt_for(model: Any) -> dict[str, Any]:
    total = sum(parameter.numel() for parameter in model.parameters())
    trainable = sum(
        parameter.numel() for parameter in model.parameters() if parameter.requires_grad
    )
    return {
        "schema": "amos.qwen-stage0-parameter-receipt",
        "version": 1,
        "totalParametersInTrainingView": total,
        "trainableAdapterParameters": trainable,
        "trainableRatio": trainable / total,
        "visionAdapterParameters": 0,
        "mtpAdapterParameters": 0,
        "status": "passed",
    }


def download_and_verify_checkpoint(base: dict[str, Any], destination: Path) -> str:
    from huggingface_hub import snapshot_download

    snapshot = snapshot_download(
        repo_id=base["repository"],
        revision=base["revision"],
        local_dir=str(destination),
    )
    for shard in base["expectedShardDigests"]:
        verify_file(destination / shard["path"], shard["sha256"], None, shard["bytes"])
    return snapshot


def verify_upstream_lineage(base: dict[str, Any], cached: Path | None = None) -> dict[str, Any]:
    """Verify the pinned upstream shards against the Hub, or reuse a matching receipt.

    A pinned revision's lineage cannot change, so a receipt already on the trainer
    disk for the same repository, revision, and checkpoint digest is reused. The
    Hub call retries with backoff because unauthenticated requests are rate
    limited; an optional HF_TOKEN raises the limit.
    """
    if cached is not None and cached.is_file():
        try:
            previous = json.loads(cached.read_text(encoding="utf-8"))
            verify_embedded_digest(previous, "cached lineage receipt")
            if (
                previous.get("schema") == "amos.qwen-upstream-lineage-receipt"
                and previous.get("status") == "passed"
                and previous.get("repository") == base["repository"]
                and previous.get("revision") == base["revision"]
                and previous.get("checkpointDigest") == base["checkpointDigest"]
                and previous.get("verifiedShards") == len(base["expectedShardDigests"])
            ):
                return previous
        except (ValueError, OSError):
            pass
    tree = fetch_upstream_tree(base)
    files = {item.get("path"): item for item in tree if item.get("type") == "file"}
    for shard in base["expectedShardDigests"]:
        remote = files.get(shard["path"])
        if not remote or remote.get("lfs", {}).get("oid") != shard["sha256"]:
            raise RuntimeError(f"upstream LFS digest drift for {shard['path']}")
        if remote.get("size") != shard["bytes"]:
            raise RuntimeError(f"upstream shard size drift for {shard['path']}")
    receipt = {
        "schema": "amos.qwen-upstream-lineage-receipt",
        "version": 1,
        "repository": base["repository"],
        "revision": base["revision"],
        "checkpointDigest": base["checkpointDigest"],
        "verifiedShards": len(base["expectedShardDigests"]),
        "status": "passed",
    }
    receipt["digest"] = digest_value(receipt)
    return receipt


def fetch_upstream_tree(base: dict[str, Any], attempts: int = 6, opener: Any = None) -> list[dict[str, Any]]:
    repository = urllib.parse.quote(base["repository"], safe="/")
    revision = urllib.parse.quote(base["revision"], safe="")
    url = (
        f"https://huggingface.co/api/models/{repository}/tree/{revision}"
        "?recursive=true&expand=true"
    )
    headers = {"user-agent": "amos-organism-trainer/1"}
    token = os.environ.get("HF_TOKEN")
    if token:
        headers["authorization"] = f"Bearer {token}"
    open_url = opener or urllib.request.urlopen
    delay = 15.0
    for attempt in range(1, attempts + 1):
        try:
            with open_url(urllib.request.Request(url, headers=headers), timeout=60) as response:
                return json.load(response)
        except urllib.error.HTTPError as error:
            retryable = error.code == 429 or error.code >= 500
            if not retryable or attempt == attempts:
                raise
            retry_after = error.headers.get("Retry-After") if error.headers else None
            wait = float(retry_after) if retry_after and retry_after.isdigit() else delay
            print(f"upstream lineage request returned {error.code}; retrying in {wait:.0f}s ({attempt}/{attempts})", flush=True)
            time.sleep(wait)
            delay = min(delay * 2, 240.0)
        except urllib.error.URLError:
            if attempt == attempts:
                raise
            time.sleep(delay)
            delay = min(delay * 2, 240.0)
    raise RuntimeError("unreachable")


def validate_contract(contract: dict[str, Any]) -> dict[str, Any]:
    version = contract.get("version")
    if contract.get("schema") != CONTRACT_SCHEMA or version not in (1, PARENT_CONTRACT_VERSION):
        raise ValueError("unsupported AMOS Qwen training contract")
    verify_embedded_digest(contract, "training contract")
    purpose = contract.get("purpose")
    stage = contract.get("recipe", {}).get("stage")
    if (purpose, stage) not in ACCEPTED_PURPOSES:
        raise ValueError("trainer accepts only the stage-zero pipeline proof or stage-one system-competence SFT")
    # Normalize-or-reject the initialization before any external work and tie the version to the
    # mode so a parent contract can never present as a version-1 contract, nor vice versa.
    initialization = normalize_initialization(contract)
    expected_version = PARENT_CONTRACT_VERSION if initialization["mode"] == "parent" else 1
    if version != expected_version:
        raise ValueError(f"a {initialization['mode']} initialization contract must be version {expected_version}")
    if initialization["mode"] == "parent":
        for criterion in PARENT_PROOF_EXIT_CRITERIA:
            if contract.get("exitCriteria", {}).get(criterion) is not True:
                raise ValueError(f"parent-continuation contract must require exit criterion {criterion}")
    if contract.get("qualityClaimAllowed") is not False or contract.get("promotionAllowed") is not False:
        raise ValueError("training contract cannot authorize quality or promotion claims")
    if stage == 1 and contract.get("selection", {}).get("trainerMayNotSelect") is not True:
        raise ValueError("stage-one contract must forbid trainer-side checkpoint selection")
    development_checkpoints = contract.get("recipe", {}).get("developmentCheckpoints")
    if development_checkpoints is not None:
        if not isinstance(development_checkpoints, list) or not development_checkpoints:
            raise ValueError("developmentCheckpoints, when present, must be a non-empty list of optimizer-update counts")
        # Reject impossible schedules before run() downloads data/base weights or loads
        # a GPU model. train() repeats this check against the actual encoded row count.
        plan_development_checkpoints(
            development_checkpoints,
            contract["recipe"]["optimization"],
            contract["dataset"]["trainingFile"]["rows"],
        )
    if contract.get("recipe", {}).get("optimization", {}).get("loss") != "assistant-tokens-only":
        raise ValueError("trainer requires assistant-token-only loss")
    validate_preference_optimization(contract)
    if contract.get("recipe", {}).get("includeVisionTowerInAdapter") is not False:
        raise ValueError("stage-zero adapter cannot target the vision tower")
    if contract.get("execution", {}).get("liveInferenceEndpointMutable") is not False:
        raise ValueError("training contract may not mutate live inference")
    if contract.get("execution", {}).get("torchNativeJitDisabled") is not True:
        raise ValueError("training contract must pin the compiler-free PyTorch eager path")
    model_class = contract.get("recipe", {}).get("modelClass")
    architecture = contract.get("base", {}).get("architecture")
    if model_class is not None and architecture is not None and model_class != architecture:
        raise ValueError("recipe.modelClass must match base.architecture")
    return initialization


def validate_preference_optimization(contract: dict[str, Any]) -> dict[str, Any] | None:
    pref = contract.get("recipe", {}).get("preferenceOptimization")
    pref_file = contract.get("dataset", {}).get("preferenceTrainingFile")
    if pref is None:
        if pref_file is not None:
            raise ValueError("dataset.preferenceTrainingFile requires recipe.preferenceOptimization")
        return None
    if not isinstance(pref, dict) or pref.get("method") != "anchored-dpo":
        raise ValueError('preferenceOptimization.method must be "anchored-dpo"')
    epochs = pref.get("epochs")
    if isinstance(epochs, bool) or not isinstance(epochs, int) or not (1 <= epochs <= 5):
        raise ValueError("preferenceOptimization.epochs must be an integer 1..5")
    for key, low, high in (
        ("beta", 0.01, 2.0),
        ("anchorWeight", 0.0, 2.0),
        ("learningRate", 1e-7, 5e-4),
    ):
        val = pref.get(key)
        if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val) or not (low <= float(val) <= high):
            raise ValueError(f"preferenceOptimization.{key} must be in [{low}, {high}]")
    accum = pref.get("gradientAccumulationSteps")
    if isinstance(accum, bool) or not isinstance(accum, int) or not (1 <= accum <= 64):
        raise ValueError("preferenceOptimization.gradientAccumulationSteps must be 1..64")
    if "lengthNormalized" in pref and not isinstance(pref.get("lengthNormalized"), bool):
        raise ValueError("preferenceOptimization.lengthNormalized must be boolean")
    if not isinstance(pref_file, dict):
        raise ValueError("preferenceOptimization requires dataset.preferenceTrainingFile")
    _require_sha256(pref_file.get("sha256"), "preferenceTrainingFile.sha256")
    rows = pref_file.get("rows")
    if isinstance(rows, bool) or not isinstance(rows, int) or rows < 1:
        raise ValueError("preferenceTrainingFile.rows must be a positive integer")
    if not isinstance(pref_file.get("path"), str) or not pref_file["path"].strip():
        raise ValueError("preferenceTrainingFile.path is required")
    return pref


def validate_dataset(manifest: dict[str, Any], contract: dict[str, Any]) -> None:
    if manifest.get("schema") != DATASET_SCHEMA or manifest.get("status") != "qualified":
        raise ValueError("unsupported or unqualified AMOS-native dataset")
    verify_embedded_digest(manifest, "dataset manifest")
    if manifest["digest"] != contract["dataset"]["manifestDigest"]:
        raise ValueError("dataset manifest digest does not match the training contract")
    for safeguard, value in contract["dataset"]["safeguards"].items():
        if (
            safeguard == "sourceSplitsDisjointByMissionFamily"
            and manifest.get("splitUnit") == "within-family"
            and manifest.get("safeguards", {}).get("sourceSplitsDisjointByEpisode") is True
            and value is False
            and manifest.get("safeguards", {}).get(safeguard) is False
        ):
            continue
        if value is not True or manifest.get("safeguards", {}).get(safeguard) is not True:
            raise ValueError(f"required dataset safeguard is absent: {safeguard}")


def verify_embedded_digest(value: dict[str, Any], label: str) -> None:
    claimed = value.get("digest")
    without_digest = {key: item for key, item in value.items() if key != "digest"}
    if not isinstance(claimed, str) or digest_value(without_digest) != claimed:
        raise ValueError(f"{label} digest does not match its contents")


_PY_SCI_NUMBER_IN_JSON = re.compile(
    r'(?<=[:\[,])(-?\d+(?:\.\d+)?)e([+-])0*(\d+)(?=[,\]\}])'
)


def _ecma_json_numbers(serialized: str) -> str:
    """Match ECMAScript JSON.stringify float formatting (fixed-point for 1e-6 <= |x| < 1e-4,
    no zero-padded exponent digits for |x| < 1e-6 or |x| >= 1e21)."""

    def _replace(match: re.Match[str]) -> str:
        raw = match.group(0)
        sign = match.group(2)
        exp = int(match.group(3))
        if sign == "-" and exp in (5, 6):
            val = float(raw)
            return f"{val:.16f}".rstrip("0").rstrip(".")
        return f"{match.group(1)}e{sign}{exp}"

    return _PY_SCI_NUMBER_IN_JSON.sub(_replace, serialized)


def digest_value(value: Any) -> str:
    serialized = json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
    encoded = _ecma_json_numbers(serialized).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def verify_file(
    path: Path,
    expected_sha256: str,
    expected_rows: int | None,
    expected_bytes: int | None = None,
) -> None:
    digest = hashlib.sha256()
    rows = 0
    size = 0
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
            size += len(chunk)
            if expected_rows is not None:
                rows += chunk.count(b"\n")
    if digest.hexdigest() != expected_sha256:
        raise ValueError(f"SHA-256 mismatch for {path.name}")
    if expected_rows is not None and rows != expected_rows:
        raise ValueError(f"row-count mismatch for {path.name}: {rows} != {expected_rows}")
    if expected_bytes is not None and size != expected_bytes:
        raise ValueError(f"byte-size mismatch for {path.name}: {size} != {expected_bytes}")


def download_and_verify_parent_adapter(parent: dict[str, Any], destination: Path) -> Path:
    """Download the pinned parent adapter and verify its config+weights file hashes before load.

    Only the two files required to load the adapter trainably are fetched. The file SHA-256 is a
    separate identity from the loaded-tensor digest verified after load; both are recorded.
    """
    destination.mkdir(parents=True, exist_ok=True)
    base_uri = parent["adapterUri"].rstrip("/")
    weights = destination / "adapter_model.safetensors"
    config = destination / "adapter_config.json"
    download_uri(f"{base_uri}/adapter_model.safetensors", weights)
    download_uri(f"{base_uri}/adapter_config.json", config)
    verify_file(weights, parent["adapterWeightsSha256"], None, parent["adapterWeightsBytes"])
    verify_file(config, parent["adapterConfigSha256"], None)
    return destination


PARENT_TENSOR_DIGEST_PROTOCOL = "amos.parent-adapter-tensor-digest.v1"


LORA_PARAMETER_NAMES = ("lora_A", "lora_B", "lora_embedding_A", "lora_embedding_B", "lora_magnitude_vector")
_ADAPTER_NAME_SEGMENT = re.compile(
    r"\.(" + "|".join(LORA_PARAMETER_NAMES) + r")\.[^.]+\."
)


def normalize_lora_tensor_name(name: str) -> str:
    """Canonicalize a LoRA tensor name so the saved-parent artifact and the loaded model agree.

    PEFT inserts the active adapter name as the path segment that immediately follows a LoRA
    parameter name in the live module state (``...lora_A.default.weight``); the saved safetensors
    keys omit it (``...lora_A.weight``). The only intentional transformation is removing that one
    adapter-name segment *after a supported LoRA parameter name*. Ordinary namespace segments
    (e.g. a module literally named ``default``) are preserved, so distinct tensors never alias;
    collisions are rejected by the digest rather than silently merged.
    """
    return _ADAPTER_NAME_SEGMENT.sub(r".\1.", name)


def adapter_tensor_digest(items: Iterable[tuple[str, str, tuple[int, ...], bytes]],
                          *, protocol_version: str = PARENT_TENSOR_DIGEST_PROTOCOL) -> str:
    """Deterministic digest of an adapter tensor state.

    ``items`` yields ``(name, dtype, shape, raw_bytes)`` where ``raw_bytes`` is the tensor's
    canonical little-endian contiguous byte serialization. Names are normalized then the full
    key set is hashed in sorted-name order with length-framed fields, so any changed
    name/shape/dtype/value, or a missing or extra tensor, changes the digest. A normalized-name
    collision is rejected rather than silently merged. This is a file-independent identity of the
    tensor *state* — never substituted for a file SHA-256.
    """
    framed: dict[str, bytes] = {}
    for name, dtype, shape, raw in items:
        key = normalize_lora_tensor_name(name)
        if key in framed:
            raise ValueError(f"duplicate normalized tensor name: {key}")
        shape_text = ",".join(str(int(dim)) for dim in shape)
        framed[key] = b"".join(_length_framed(part) for part in (
            key.encode("utf-8"), str(dtype).encode("utf-8"), shape_text.encode("utf-8"), bytes(raw)
        ))
    digest = hashlib.sha256()
    digest.update(_length_framed(protocol_version.encode("utf-8")))
    digest.update(_length_framed(str(len(framed)).encode("utf-8")))
    for key in sorted(framed):
        digest.update(framed[key])
    return digest.hexdigest()


def _length_framed(value: bytes) -> bytes:
    return len(value).to_bytes(8, "big") + value


def assert_parent_update_receipt(receipt: dict[str, Any]) -> None:
    """Reject a parent-update receipt that does not prove a real continuation.

    A copied parent (final == loaded), a misloaded parent (loaded != expected), zero optimizer
    steps, a non-reset optimizer, an unchanged saved reload, or a child file identical to the
    parent all fail here. File hashes and tensor-state hashes are validated as separate
    identities.
    """
    if receipt.get("protocolVersion") != PARENT_TENSOR_DIGEST_PROTOCOL:
        raise ValueError("parent-update receipt protocol version is missing or unsupported")
    for field in ("parentWeightSha256", "parentConfigSha256", "trainingContractSha256",
                  "childWeightSha256", "expectedParentTensorSha256", "loadedInitialTensorSha256",
                  "finalTensorSha256", "reloadedTensorSha256"):
        if not (isinstance(receipt.get(field), str) and SHA256_HEX.match(receipt[field])):
            raise ValueError(f"parent-update receipt field {field} must be a SHA-256 hex digest")
    if receipt["loadedInitialTensorSha256"] != receipt["expectedParentTensorSha256"]:
        raise ValueError("loaded initial tensor state does not match the independently derived parent state")
    if receipt["finalTensorSha256"] == receipt["loadedInitialTensorSha256"]:
        raise ValueError("final child tensor state is identical to the loaded parent: no update occurred")
    if receipt["reloadedTensorSha256"] != receipt["finalTensorSha256"]:
        raise ValueError("freshly reloaded child tensor state does not match the final trained state")
    if receipt["childWeightSha256"] == receipt["parentWeightSha256"]:
        raise ValueError("saved child weights are byte-identical to the parent weights")
    updates = receipt.get("optimizerUpdates")
    if not isinstance(updates, int) or isinstance(updates, bool) or updates <= 0:
        raise ValueError("optimizerUpdates must be a positive integer of completed optimizer steps")
    if receipt.get("optimizer") != "reset":
        raise ValueError('parent-update receipt optimizer must be "reset"')
    if receipt.get("baseUnchanged") is not True:
        raise ValueError("parent-update receipt must record baseUnchanged=true")
    if receipt.get("savedReloadExact") is not True:
        raise ValueError("parent-update receipt must record savedReloadExact=true")


def lora_tensor_items_from_model(model: Any) -> Iterable[tuple[str, str, tuple[int, ...], bytes]]:
    """Yield the FULL LoRA adapter tensor state of a PeftModel as digest items (runtime/torch).

    The full state is observed independently of trainability so a frozen extra adapter tensor is
    never silently dropped, and the same collector works on an is_trainable=False reload (it must
    not return an empty state there). Whether the intended tensors are trainable is asserted
    separately by assert_single_trainable_adapter.
    """
    import torch

    for name, param in model.named_parameters():
        if "lora_" in name:
            tensor = param.detach().cpu().contiguous()
            raw = tensor.flatten().view(torch.uint8).numpy().tobytes()
            yield (name, str(param.dtype), tuple(int(dim) for dim in param.shape), raw)


def expected_parent_tensor_items(safetensors_path: Path) -> Iterable[tuple[str, str, tuple[int, ...], bytes]]:
    """Yield the parent adapter tensors read directly from the hash-verified safetensors file.

    The expected parent tensor state is derived independently from the saved artifact, never
    copied from the loaded model, so a misloaded parent is detectable (runtime/torch).
    """
    from safetensors import safe_open  # type: ignore[import-not-found]

    import torch

    with safe_open(str(safetensors_path), framework="pt") as handle:
        for key in handle.keys():
            tensor = handle.get_tensor(key).detach().cpu().contiguous()
            raw = tensor.flatten().view(torch.uint8).numpy().tobytes()
            yield (key, str(tensor.dtype), tuple(int(dim) for dim in tensor.shape), raw)


def assert_loaded_parent_matches_expected(loaded_initial_sha256: str, expected_parent_sha256: str) -> None:
    """Fail before spending any training budget if the trainably loaded parent state does not
    match the state independently derived from the saved artifact (the
    loadedParentTensorEqualityRequiredBeforeFirstStep obligation)."""
    if loaded_initial_sha256 != expected_parent_sha256:
        raise RuntimeError(
            "loaded parent adapter state does not match the expected saved parent state; "
            "refusing to train a misloaded parent"
        )


def stage_one_result_status(mode: str) -> str:
    """A parent continuation reports a distinct pending status so the existing vLLM verifier —
    which only accepts the fresh status and then empties remainingExitCriteria — fails closed
    until the observed parent tensor/update receipts land."""
    return "adapter-built-awaiting-vllm-load-proof" if mode == "fresh" else "parent-adapter-built-awaiting-observed-parent-proof"


def stage_one_remaining_exit_criteria(mode: str) -> list[str]:
    if mode == "fresh":
        return ["vllm-adapter-load-proof"]
    return [*PARENT_PROOF_EXIT_CRITERIA, "vllm-adapter-load-proof"]


def verify_parent_adapter_config(config: dict[str, Any], adapter_recipe: dict[str, Any]) -> None:
    """Bind the hash-verified parent adapter_config.json to the child recipe before load.

    PeftModel.from_pretrained loads the SAVED config, so comparing declared ranks is not enough:
    the effective rank/alpha/dropout/bias/target modules and LoRA semantics must match the child
    recipe, and unsupported features are rejected rather than silently training different
    hyperparameters. `inference_mode: true` is intentionally accepted because is_trainable=True
    overrides it on load.
    """
    if config.get("peft_type") != "LORA":
        raise ValueError("parent adapter must be a LoRA adapter (peft_type=LORA)")
    if config.get("task_type") != "CAUSAL_LM":
        raise ValueError("parent adapter task_type must be CAUSAL_LM")
    if config.get("r") != adapter_recipe["rank"]:
        raise ValueError("parent adapter rank does not match the child recipe rank")
    if config.get("lora_alpha") != adapter_recipe["alpha"]:
        raise ValueError("parent adapter alpha does not match the child recipe alpha")
    if config.get("lora_dropout") != adapter_recipe["dropout"]:
        raise ValueError("parent adapter dropout does not match the child recipe dropout")
    if config.get("bias") != adapter_recipe["bias"]:
        raise ValueError("parent adapter bias does not match the child recipe bias")
    if set(config.get("target_modules") or []) != set(adapter_recipe["targetModules"]):
        raise ValueError("parent adapter target modules do not match the child recipe")
    # Reject every unmodeled selector/override that would change effective LoRA semantics. The
    # approved archived S6 config has all of these disabled; alternate parents are not supported
    # until each is explicitly modeled (Codex 020530Z).
    for unsupported in (
        "rank_pattern", "alpha_pattern", "modules_to_save", "layers_to_transform", "layers_pattern",
        "exclude_modules", "target_parameters", "layer_replication",
    ):
        if config.get(unsupported):
            raise ValueError(f"unsupported parent adapter setting for continuation: {unsupported}")
    # DoRA / rsLoRA / fan_in_fan_out / lora_bias must be an explicit False (or absent); a truthy
    # or non-boolean value is rejected rather than silently changing the adapter parameterization.
    for boolean_flag in ("use_rslora", "use_dora", "fan_in_fan_out", "lora_bias"):
        value = config.get(boolean_flag)
        if value not in (None, False):
            raise ValueError(f"unsupported parent adapter setting for continuation: {boolean_flag}")


def assert_single_trainable_adapter(model: Any) -> None:
    """A parent continuation loads exactly one adapter and trains it — never stacks a second."""
    adapters = getattr(model, "peft_config", {})
    if len(adapters) != 1:
        raise RuntimeError(f"expected exactly one loaded adapter, found {len(adapters)}")
    active = getattr(model, "active_adapters", None)
    active_list = active() if callable(active) else active
    if active_list is not None and len(list(active_list)) != 1:
        raise RuntimeError("exactly one adapter must be active for a parent continuation")
    # Every intended parent LoRA tensor must be trainable on the initial load: a partially
    # frozen parent (e.g. trainable lora_A but frozen lora_B) would otherwise train only part of
    # the adapter. This is an initial-load-only assertion; it is never run on the frozen reload.
    frozen = []
    found = False
    for name, param in model.named_parameters():
        if "lora_" in name:
            found = True
            if not getattr(param, "requires_grad", False):
                frozen.append(name)
    if not found:
        raise RuntimeError("no LoRA parameters found on the loaded parent adapter")
    if frozen:
        raise RuntimeError(f"every LoRA tensor of a parent continuation must be trainable on initial load; {len(frozen)} frozen")


def digest_tree(root: Path) -> list[dict[str, Any]]:
    files = []
    for path in sorted(candidate for candidate in root.rglob("*") if candidate.is_file()):
        files.append({
            "path": str(path.relative_to(root)),
            "sha256": file_sha256(path),
            "bytes": path.stat().st_size,
        })
    return files


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_json_lines(path: Path) -> list[dict[str, Any]]:
    rows = []
    with path.open("r", encoding="utf-8") as handle:
        for line in handle:
            if line.strip():
                rows.append(json.loads(line))
    return rows


def load_json_uri(uri: str, destination: Path) -> dict[str, Any]:
    download_uri(uri, destination)
    with destination.open("r", encoding="utf-8") as handle:
        return json.load(handle)


def download_uri(uri: str, destination: Path) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    parsed = urllib.parse.urlparse(uri)
    if parsed.scheme == "s3":
        import boto3

        boto3.client("s3").download_file(parsed.netloc, parsed.path.lstrip("/"), str(destination))
    elif parsed.scheme in ("", "file"):
        source = Path(parsed.path).resolve()
        destination.write_bytes(source.read_bytes())
    else:
        raise ValueError(f"unsupported immutable input URI scheme: {parsed.scheme}")


def upload_tree(root: Path, output_uri: str) -> None:
    parsed = urllib.parse.urlparse(output_uri)
    if parsed.scheme != "s3":
        raise ValueError("stage-zero output URI must use s3://")
    import boto3

    client = boto3.client("s3")
    prefix = parsed.path.lstrip("/").rstrip("/")
    for path in sorted(candidate for candidate in root.rglob("*") if candidate.is_file()):
        if path.is_relative_to(root / "base-model"):
            continue
        relative = path.relative_to(root).as_posix()
        key = f"{prefix}/{relative}" if prefix else relative
        client.upload_file(str(path), parsed.netloc, key)


def join_uri(base: str, name: str) -> str:
    return f"{base.rstrip('/')}/{name.lstrip('/')}"


def write_json(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8")


if __name__ == "__main__":
    sys.exit(main())
