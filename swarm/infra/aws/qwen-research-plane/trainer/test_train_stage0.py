import importlib.util
import sys
import tempfile
import unittest
from collections import UserDict
from pathlib import Path


MODULE_PATH = Path(__file__).with_name("train_stage0.py")
SPEC = importlib.util.spec_from_file_location("amos_train_stage0", MODULE_PATH)
TRAINER = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(TRAINER)


def _ensure_torch():
    """Provide a CPU-free torch stub for the RNG tests on hosts without torch.

    The trainer image always carries real torch; on a bare test host the
    RNG-neutrality tests exercise TRAINER's capture/restore/serialize logic
    through a deterministic in-memory stand-in instead of failing the whole
    module import.
    """

    try:
        import torch  # noqa: F401
        return torch
    except ModuleNotFoundError:
        pass
    import types

    stub = types.ModuleType("torch")

    class _Generator:
        def __init__(self):
            self._state = 0

        def manual_seed(self, seed):
            self._state = int(seed)
            return self

        def get_state(self):
            return _ByteTensor(list(self._state.to_bytes(8, "little", signed=True)))

        def set_state(self, state):
            # torch generator states round-trip as opaque payloads; the stub
            # only needs the first little-endian word (the LCG state) back.
            self._state = int.from_bytes(bytes(state)[:8], "little", signed=False)

    class _ByteTensor:
        """Minimal bytes-like stand-in for the torch RNG-state byte tensors.

        Wraps a raw little-endian ``uint64`` payload: ``bytes()`` yields the
        raw state (what ``_bytetensor_to_hex`` serializes), ``tolist()``
        yields one element per byte (what ``_hex_to_bytetensor`` rebuilds),
        and equality is a true value comparison.
        """

        def __init__(self, data):
            if hasattr(data, "__next__"):
                data = list(data)
            if isinstance(data, (list, tuple)):
                self._data = bytes(bytearray(int(item) & 0xFF for item in data))
            else:
                self._data = bytes(bytearray(data))

        def contiguous(self):
            return self

        def view(self, _shape):
            return self

        def tolist(self):
            return list(self._data)

        def __bytes__(self):
            return self._data

        def __eq__(self, other):
            if isinstance(other, _ByteTensor):
                return self._data == other._data
            return NotImplemented

    def _stub_tensor(data, dtype=None):
        return _ByteTensor(data)

    class _Rng:
        # One deterministic stream per RNG object, so a manual_seed(99) stream
        # and a manual_seed(7) generator stream evolve independently (mirrors
        # real torch, where each Generator carries its own state).
        def __init__(self, seed=0):
            self.state = int(seed)

        def manual_seed(self, seed):
            self.state = int(seed)

        def get_rng_state(self):
            return _ByteTensor(list(self.state.to_bytes(8, "little", signed=True)))

        def set_rng_state(self, state):
            self.state = int.from_bytes(bytes(state), "little", signed=True)

        def rand(self, *shape, generator=None):
            if generator is None:
                self.state = (self.state * 1103515245 + 12345) % (2**31)
                value = self.state
            else:
                generator._state = (generator._state * 1103515245 + 12345) % (2**31)
                value = generator._state
            total = 1
            for extent in shape:
                total *= extent
            return _ByteTensor(
                [(value + index) % (2**31) for index in range(total)]
            )

        def equal(self, left, right):
            return left == right

    stub.tensor = _stub_tensor
    stub.uint8 = "uint8"
    stub._RngInstance = _Rng()
    stub.manual_seed = _RngInstance_manual_seed = _Rng().manual_seed
    stub.get_rng_state = lambda: _Rng().get_rng_state() if False else _stub_global_state()
    stub.set_rng_state = lambda state: _stub_global_state().set_rng_state(state)
    stub.rand = lambda *shape, generator=None: _stub_global_state().rand(*shape, generator=generator)
    stub.equal = lambda left, right: left == right
    stub.Generator = _Generator

    def _stub_global_state():
        if not hasattr(stub, "_global"):
            stub._global = _Rng()
        return stub._global

    stub.get_rng_state = lambda: _stub_global_state().get_rng_state()
    stub.set_rng_state = lambda state: _stub_global_state().set_rng_state(state)
    stub.rand = lambda *shape, generator=None: _stub_global_state().rand(*shape, generator=generator)
    stub.manual_seed = lambda seed: _stub_global_state().manual_seed(seed)

    # capture_rng_state/restore_rng_state probe torch.cuda.is_available()
    # unconditionally, so the stub needs a cuda namespace that reports no GPUs.
    cuda_stub = types.ModuleType("torch.cuda")
    cuda_stub.is_available = lambda: False
    cuda_stub.device_count = lambda: 0
    cuda_stub.manual_seed_all = lambda seed: None
    cuda_stub.get_rng_state_all = lambda: []
    cuda_stub.set_rng_state_all = lambda states: None
    stub.cuda = cuda_stub
    sys.modules["torch.cuda"] = cuda_stub

    sys.modules["torch"] = stub
    return stub


torch = _ensure_torch()


class FakeTokenizer:
    def apply_chat_template(self, messages, **kwargs):
        if len(messages) == 2 and kwargs.get("add_generation_prompt"):
            return [10, 11, 12]
        if len(messages) == 3 and not kwargs.get("add_generation_prompt"):
            return [10, 11, 12, 20, 21]
        raise AssertionError("unexpected chat-template call")


class DriftedTokenizer(FakeTokenizer):
    def apply_chat_template(self, messages, **kwargs):
        if len(messages) == 3:
            return [99, 20]
        return super().apply_chat_template(messages, **kwargs)


class BatchEncodingTokenizer(FakeTokenizer):
    def apply_chat_template(self, messages, **kwargs):
        input_ids = super().apply_chat_template(messages, **kwargs)
        return UserDict({"input_ids": input_ids, "attention_mask": [1] * len(input_ids)})


ROW = {
    "messages": [
        {"role": "system", "content": "system"},
        {"role": "user", "content": "user"},
        {"role": "assistant", "content": "target"},
    ],
    "metadata": {"exampleId": "example-1"},
}


class ToolTraceTokenizer(FakeTokenizer):
    """Renders a multi-turn tool trace: three masked context turns then the
    supervised final assistant target. Records every apply_chat_template call
    so the test can assert row.tools is forwarded."""

    def __init__(self):
        self.calls = []

    def apply_chat_template(self, messages, **kwargs):
        self.calls.append(
            {
                "count": len(messages),
                "add_generation_prompt": kwargs.get("add_generation_prompt"),
                "tools": kwargs.get("tools"),
            }
        )
        if len(messages) == 3 and kwargs.get("add_generation_prompt"):
            return [10, 11, 12, 13]
        if len(messages) == 4 and not kwargs.get("add_generation_prompt"):
            return [10, 11, 12, 13, 30, 31]
        raise AssertionError("unexpected chat-template call")


class ToolKwargSpyTokenizer(FakeTokenizer):
    """Legacy-row guard: records whether a tools keyword ever reached the
    pinned chat template so tool-free rows can be proven to render as before."""

    def __init__(self):
        self.saw_tools_kwarg = False

    def apply_chat_template(self, messages, **kwargs):
        if "tools" in kwargs:
            self.saw_tools_kwarg = True
        return super().apply_chat_template(messages, **kwargs)


TOOL_ROW = {
    "messages": [
        {"role": "system", "content": "system"},
        {"role": "user", "content": "compute 21 + 21"},
        {"role": "tool", "content": "result=42"},
        {"role": "assistant", "content": "the answer is 42"},
    ],
    "tools": [{"type": "function", "function": {"name": "calc"}}],
    "metadata": {"exampleId": "tool-1"},
}


class StageZeroTrainerTests(unittest.TestCase):
    def _contract(self, purpose, stage, **overrides):
        contract = {
            "schema": "amos.qwen-adapter-training-contract",
            "version": 1,
            "id": "contract-under-test",
            "purpose": purpose,
            "qualityClaimAllowed": False,
            "promotionAllowed": False,
            "recipe": {
                "stage": stage,
                "optimization": {"loss": "assistant-tokens-only"},
                "includeVisionTowerInAdapter": False,
            },
            "selection": {"trainerMayNotSelect": True},
            "execution": {"liveInferenceEndpointMutable": False, "torchNativeJitDisabled": True},
        }
        contract.update(overrides)
        contract["digest"] = TRAINER.digest_value({k: v for k, v in contract.items() if k != "digest"})
        return contract

    def test_validate_contract_accepts_stage_zero_proof_and_stage_one_sft(self):
        TRAINER.validate_contract(self._contract("pipeline-and-lineage-proof", 0))
        TRAINER.validate_contract(self._contract("amos-system-competence-sft", 1))

    def test_validate_contract_rejects_unknown_stage_quality_claims_and_self_selection(self):
        with self.assertRaises(ValueError):
            TRAINER.validate_contract(self._contract("amos-system-competence-sft", 2))
        with self.assertRaises(ValueError):
            TRAINER.validate_contract(self._contract("pipeline-and-lineage-proof", 1))
        with self.assertRaises(ValueError):
            TRAINER.validate_contract(self._contract("amos-system-competence-sft", 1, qualityClaimAllowed=True))
        with self.assertRaises(ValueError):
            TRAINER.validate_contract(self._contract("amos-system-competence-sft", 1, selection={"trainerMayNotSelect": False}))

    def test_upstream_tree_retries_rate_limits_then_succeeds(self):
        import io
        import urllib.error
        calls = {"n": 0}

        class Response(io.StringIO):
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def opener(request, timeout):
            calls["n"] += 1
            if calls["n"] < 3:
                raise urllib.error.HTTPError(request.full_url, 429, "Too Many Requests", {"Retry-After": "0"}, None)
            return Response('[{"type":"file","path":"x"}]')

        base = {"repository": "Qwen/Qwen3.8-27B", "revision": "a" * 40}
        tree = TRAINER.fetch_upstream_tree(base, attempts=4, opener=opener)
        self.assertEqual(tree, [{"type": "file", "path": "x"}])
        self.assertEqual(calls["n"], 3)

    def test_upstream_lineage_reuses_matching_cached_receipt(self):
        base = {"repository": "Qwen/Qwen3.8-27B", "revision": "a" * 40, "checkpointDigest": "b" * 64, "expectedShardDigests": [{}] * 18}
        receipt = {
            "schema": "amos.qwen-upstream-lineage-receipt", "version": 1,
            "repository": base["repository"], "revision": base["revision"],
            "checkpointDigest": base["checkpointDigest"], "verifiedShards": 18, "status": "passed",
        }
        receipt["digest"] = TRAINER.digest_value(receipt)
        with tempfile.TemporaryDirectory() as root:
            cached = Path(root) / "upstream-lineage-receipt.json"
            cached.write_text(__import__("json").dumps(receipt), encoding="utf-8")
            self.assertEqual(TRAINER.verify_upstream_lineage(base, cached=cached), receipt)
            drifted = dict(receipt, revision="c" * 40)
            drifted["digest"] = TRAINER.digest_value({k: v for k, v in drifted.items() if k != "digest"})
            cached.write_text(__import__("json").dumps(drifted), encoding="utf-8")
            original = TRAINER.fetch_upstream_tree
            TRAINER.fetch_upstream_tree = lambda base_arg, **kwargs: (_ for _ in ()).throw(RuntimeError("network disabled in test"))
            try:
                with self.assertRaisesRegex(RuntimeError, "network disabled"):
                    TRAINER.verify_upstream_lineage(base, cached=cached)
            finally:
                TRAINER.fetch_upstream_tree = original

    def test_digest_matches_javascript_canonical_research_digest(self):
        value = {"b": [True, 0.0002, "AMOS"], "a": {"z": None, "n": 64}}
        self.assertEqual(
            TRAINER.digest_value(value),
            "48eeb8f6293433064c45652db6614fdd74d793236181573568d75a598293bbf0",
        )

    def test_encode_masks_prompt_and_supervises_only_assistant_tokens(self):
        encoded = TRAINER.encode_example(FakeTokenizer(), ROW, 32)
        self.assertEqual(encoded["input_ids"], [10, 11, 12, 20, 21])
        self.assertEqual(
            encoded["labels"],
            [TRAINER.IGNORE_INDEX, TRAINER.IGNORE_INDEX, TRAINER.IGNORE_INDEX, 20, 21],
        )

    def test_encode_fails_closed_if_chat_template_boundary_drifts(self):
        with self.assertRaisesRegex(ValueError, "loss boundary"):
            TRAINER.encode_example(DriftedTokenizer(), ROW, 32)

    def test_encode_normalizes_transformers_five_batch_encoding_shape(self):
        encoded = TRAINER.encode_example(BatchEncodingTokenizer(), ROW, 32)
        self.assertEqual(encoded["input_ids"], [10, 11, 12, 20, 21])
        self.assertEqual(encoded["labels"][-2:], [20, 21])

    def test_encode_tool_trace_masks_context_and_supervises_only_final_assistant(self):
        encoded = TRAINER.encode_example(ToolTraceTokenizer(), TOOL_ROW, 32)
        self.assertEqual(encoded["input_ids"], [10, 11, 12, 13, 30, 31])
        # System, user and tool-result context are masked; only the final
        # assistant target tokens are supervised.
        self.assertEqual(
            encoded["labels"],
            [
                TRAINER.IGNORE_INDEX,
                TRAINER.IGNORE_INDEX,
                TRAINER.IGNORE_INDEX,
                TRAINER.IGNORE_INDEX,
                30,
                31,
            ],
        )

    def test_encode_forwards_row_tools_to_chat_template(self):
        tokenizer = ToolTraceTokenizer()
        TRAINER.encode_example(tokenizer, TOOL_ROW, 32)
        self.assertTrue(tokenizer.calls)
        self.assertTrue(
            all(call["tools"] == TOOL_ROW["tools"] for call in tokenizer.calls)
        )

    def test_encode_does_not_pass_tools_for_tool_free_rows(self):
        tokenizer = ToolKwargSpyTokenizer()
        TRAINER.encode_example(tokenizer, ROW, 32)
        self.assertFalse(tokenizer.saw_tools_kwarg)

    def test_encode_rejects_row_whose_final_message_is_not_assistant(self):
        row = {
            "messages": [
                {"role": "system", "content": "system"},
                {"role": "user", "content": "user"},
            ]
        }
        with self.assertRaisesRegex(ValueError, "final SFT row message"):
            TRAINER.encode_example(FakeTokenizer(), row, 32)

    def test_encode_rejects_unknown_message_role(self):
        row = {
            "messages": [
                {"role": "system", "content": "system"},
                {"role": "reviewer", "content": "nope"},
                {"role": "assistant", "content": "target"},
            ]
        }
        with self.assertRaisesRegex(ValueError, "message role"):
            TRAINER.encode_example(FakeTokenizer(), row, 32)

    def test_file_receipt_checks_digest_rows_and_size(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "data.jsonl"
            path.write_text('{"a":1}\n{"a":2}\n', encoding="utf-8")
            digest = TRAINER.file_sha256(path)
            TRAINER.verify_file(path, digest, 2, path.stat().st_size)
            with self.assertRaisesRegex(ValueError, "row-count mismatch"):
                TRAINER.verify_file(path, digest, 3)


class ParentInitializationTests(unittest.TestCase):
    PARENT = {
        "adapterUri": "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/pilot-2026-09-09/runs/pilot-060909-r32-s20260909/adapter",
        "parentContractId": "stage1-2026-09-09-pilot-r32-s20260909",
        "adapterConfigSha256": "edf24b93506b19ea31631fe10020918185b5efca36800084879694e651deb352",
        "adapterWeightsSha256": "36fd8741c18e1a1478629473c7701584e8e9bc92f890eeedf3effff5d3638528",
        "adapterWeightsBytes": 933974032,
        "rank": 32,
    }

    def _parent_contract(self, **init_overrides):
        parent = dict(self.PARENT)
        parent.update(init_overrides.pop("parent", {}))
        initialization = {"mode": "parent", "optimizer": "reset", "parent": parent}
        initialization.update(init_overrides)
        contract = {
            "schema": "amos.qwen-adapter-training-contract",
            "version": init_overrides.pop("version", 2),
            "id": "stage1-parent-under-test",
            "purpose": "amos-system-competence-sft",
            "qualityClaimAllowed": False,
            "promotionAllowed": False,
            "recipe": {
                "stage": 1,
                "adapter": {"rank": 32},
                "initialization": initialization,
                "optimization": {"loss": "assistant-tokens-only"},
                "includeVisionTowerInAdapter": False,
            },
            "selection": {"trainerMayNotSelect": True},
            "execution": {"liveInferenceEndpointMutable": False, "torchNativeJitDisabled": True},
            "exitCriteria": {k: True for k in TRAINER.PARENT_PROOF_EXIT_CRITERIA},
        }
        contract["digest"] = TRAINER.digest_value({k: v for k, v in contract.items() if k != "digest"})
        return contract

    def test_validate_accepts_a_well_formed_parent_v2_contract(self):
        self.assertEqual(TRAINER.validate_contract(self._parent_contract())["mode"], "parent")

    def test_parent_mode_must_be_version_2(self):
        c = self._parent_contract()
        c["version"] = 1
        c["digest"] = TRAINER.digest_value({k: v for k, v in c.items() if k != "digest"})
        with self.assertRaises(ValueError):
            TRAINER.validate_contract(c)

    def test_parent_contract_missing_a_proof_criterion_is_rejected(self):
        c = self._parent_contract()
        del c["exitCriteria"]["childAdapterMustDifferFromParentProbe"]
        c["digest"] = TRAINER.digest_value({k: v for k, v in c.items() if k != "digest"})
        with self.assertRaises(ValueError):
            TRAINER.validate_contract(c)

    def test_normalize_defaults_missing_flags_to_true_and_never_false(self):
        c = self._parent_contract()  # fixture omits loadTrainable/stackingForbidden
        self.assertNotIn("loadTrainable", c["recipe"]["initialization"]["parent"])
        result = TRAINER.normalize_initialization(c)
        self.assertIs(result["parent"]["loadTrainable"], True)
        self.assertIs(result["parent"]["stackingForbidden"], True)

    def test_normalize_rejects_explicit_false_flags(self):
        c = self._parent_contract(parent={"loadTrainable": False})
        with self.assertRaises(ValueError):
            TRAINER.normalize_initialization(c)

    def test_normalize_rejects_unknown_mode_and_does_not_fall_back_to_fresh(self):
        c = self._parent_contract()
        c["recipe"]["initialization"]["mode"] = "warmstart"
        with self.assertRaises(ValueError):
            TRAINER.normalize_initialization(c)

    def test_normalize_requires_explicit_optimizer_reset(self):
        c = self._parent_contract()
        del c["recipe"]["initialization"]["optimizer"]
        with self.assertRaises(ValueError):
            TRAINER.normalize_initialization(c)

    def test_normalize_trims_mode_and_optimizer(self):
        c = self._parent_contract()
        c["recipe"]["initialization"]["mode"] = " parent "
        c["recipe"]["initialization"]["optimizer"] = " reset "
        self.assertEqual(TRAINER.normalize_initialization(c)["mode"], "parent")

    def test_normalize_rejects_parent_rank_that_disagrees_with_adapter_rank(self):
        c = self._parent_contract(parent={"rank": 16})
        with self.assertRaises(ValueError):
            TRAINER.normalize_initialization(c)

    def test_absent_initialization_is_historical_fresh(self):
        self.assertEqual(TRAINER.normalize_initialization({"recipe": {}})["mode"], "fresh")

    def test_parent_adapter_download_verifies_file_hashes(self):
        import hashlib as _h
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            weights_body = b"parent-weights"
            config_body = b'{"peft_type":"LORA"}'
            def fake_download(uri, dest):
                dest.write_bytes(weights_body if dest.name.endswith(".safetensors") else config_body)
            original = TRAINER.download_uri
            TRAINER.download_uri = fake_download
            try:
                parent = dict(self.PARENT)
                parent["adapterWeightsSha256"] = _h.sha256(weights_body).hexdigest()
                parent["adapterConfigSha256"] = _h.sha256(config_body).hexdigest()
                parent["adapterWeightsBytes"] = len(weights_body)
                out = TRAINER.download_and_verify_parent_adapter(parent, root / "p")
                self.assertTrue((out / "adapter_model.safetensors").is_file())
                parent["adapterWeightsSha256"] = "0" * 64
                with self.assertRaises(ValueError):
                    TRAINER.download_and_verify_parent_adapter(parent, root / "q")
            finally:
                TRAINER.download_uri = original



class ParentAdapterConfigBindingTests(unittest.TestCase):
    RECIPE = {"type": "lora", "rank": 32, "alpha": 64, "dropout": 0.05, "bias": "none",
              "targetModules": ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj",
                                "down_proj", "in_proj_qkv", "in_proj_z", "in_proj_b", "in_proj_a", "out_proj"]}

    def _config(self, **overrides):
        cfg = {"peft_type": "LORA", "task_type": "CAUSAL_LM", "r": 32, "lora_alpha": 64,
               "lora_dropout": 0.05, "bias": "none", "inference_mode": True,
               "target_modules": list(self.RECIPE["targetModules"])}
        cfg.update(overrides)
        return cfg

    def test_archived_matching_config_is_accepted_including_inference_mode_true(self):
        # is_trainable=True overrides the saved inference_mode; it must NOT be rejected.
        TRAINER.verify_parent_adapter_config(self._config(inference_mode=True), self.RECIPE)

    def test_effective_config_drift_is_rejected(self):
        for override in [{"r": 16}, {"lora_alpha": 128}, {"lora_dropout": 0.9},
                         {"bias": "all"}, {"target_modules": ["q_proj"]},
                         {"rank_pattern": {"q_proj": 16}}, {"alpha_pattern": {"q_proj": 128}},
                         {"use_rslora": True}, {"use_dora": True},
                         {"modules_to_save": ["embed_tokens"]}, {"layers_to_transform": [0, 1]},
                         {"peft_type": "IA3"}, {"task_type": "SEQ_CLS"},
                         {"exclude_modules": ["lm_head"]}, {"target_parameters": ["foo"]},
                         {"layer_replication": [[0, 2]]}, {"fan_in_fan_out": True},
                         {"lora_bias": True}, {"use_dora": "yes"}, {"use_rslora": 1}]:
            with self.subTest(override=override):
                with self.assertRaises(ValueError):
                    TRAINER.verify_parent_adapter_config(self._config(**override), self.RECIPE)

    def test_explicit_false_flags_are_accepted(self):
        TRAINER.verify_parent_adapter_config(
            self._config(use_rslora=False, use_dora=False, fan_in_fan_out=False, lora_bias=False),
            self.RECIPE,
        )


class ParentPendingProofStatusTests(unittest.TestCase):
    def test_parent_status_and_remaining_criteria_differ_from_fresh(self):
        self.assertEqual(TRAINER.stage_one_result_status("fresh"), "adapter-built-awaiting-vllm-load-proof")
        parent_status = TRAINER.stage_one_result_status("parent")
        self.assertNotEqual(parent_status, "adapter-built-awaiting-vllm-load-proof")
        remaining = TRAINER.stage_one_remaining_exit_criteria("parent")
        for criterion in TRAINER.PARENT_PROOF_EXIT_CRITERIA:
            self.assertIn(criterion, remaining)
        self.assertIn("vllm-adapter-load-proof", remaining)

    def test_legacy_vllm_verifier_fails_closed_on_a_parent_report(self):
        import importlib.util as _u
        verifier_path = MODULE_PATH.parent.parent / "adapter-verifier" / "verify_vllm_adapter.py"
        spec = _u.spec_from_file_location("pr98_legacy_verifier", verifier_path)
        verifier = _u.module_from_spec(spec)
        spec.loader.exec_module(verifier)
        with tempfile.TemporaryDirectory() as tmp:
            adapter = Path(tmp)
            (adapter / "adapter_model.safetensors").write_bytes(b"synthetic")
            (adapter / "adapter_config.json").write_bytes(b"{}")
            report = {"schema": "amos.qwen-adapter-stage0-result",
                      "status": TRAINER.stage_one_result_status("parent"),
                      "promotionAllowed": False, "qualityClaimAllowed": False,
                      "parameters": {"initializationMode": "parent"},
                      "remainingExitCriteria": TRAINER.stage_one_remaining_exit_criteria("parent")}
            with self.assertRaises((RuntimeError, ValueError, KeyError)):
                verifier._validate_lineage(report, adapter)


class ParentTensorDigestTests(unittest.TestCase):
    def _items(self):
        return [("base_model.model.q_proj.lora_A.default.weight", "bfloat16", (32, 4096), b"\x01\x02"),
                ("base_model.model.q_proj.lora_B.default.weight", "bfloat16", (4096, 32), b"\x03\x04")]

    def test_name_normalization_removes_default_adapter_segment(self):
        self.assertEqual(TRAINER.normalize_lora_tensor_name("x.lora_A.default.weight"), "x.lora_A.weight")

    def test_digest_is_order_independent(self):
        items = self._items()
        self.assertEqual(TRAINER.adapter_tensor_digest(items), TRAINER.adapter_tensor_digest(list(reversed(items))))

    def test_loaded_and_saved_names_agree_after_normalization(self):
        loaded = self._items()
        saved = [("base_model.model.q_proj.lora_A.weight", "bfloat16", (32, 4096), b"\x01\x02"),
                 ("base_model.model.q_proj.lora_B.weight", "bfloat16", (4096, 32), b"\x03\x04")]
        self.assertEqual(TRAINER.adapter_tensor_digest(loaded), TRAINER.adapter_tensor_digest(saved))

    def test_changed_value_shape_dtype_or_name_changes_digest(self):
        base = TRAINER.adapter_tensor_digest(self._items())
        for mutate in [
            lambda it: [(it[0][0], it[0][1], it[0][2], b"\x09\x09"), it[1]],
            lambda it: [(it[0][0], it[0][1], (16, 4096), it[0][3]), it[1]],
            lambda it: [(it[0][0], "float16", it[0][2], it[0][3]), it[1]],
            lambda it: [("base_model.model.k_proj.lora_A.default.weight", it[0][1], it[0][2], it[0][3]), it[1]],
        ]:
            self.assertNotEqual(base, TRAINER.adapter_tensor_digest(mutate(self._items())))

    def test_missing_or_extra_tensor_changes_digest(self):
        base = TRAINER.adapter_tensor_digest(self._items())
        self.assertNotEqual(base, TRAINER.adapter_tensor_digest(self._items()[:1]))
        extra = self._items() + [("base_model.model.v_proj.lora_A.default.weight", "bfloat16", (32, 4096), b"\x07")]
        self.assertNotEqual(base, TRAINER.adapter_tensor_digest(extra))

    def test_duplicate_normalized_name_is_rejected(self):
        dup = self._items() + [("base_model.model.q_proj.lora_A.default.weight", "bfloat16", (32, 4096), b"\xff")]
        with self.assertRaises(ValueError):
            TRAINER.adapter_tensor_digest(dup)

    def test_namespace_default_segment_is_not_stripped(self):
        # A module literally named "default" (not the adapter segment after a lora param) must
        # NOT alias its sibling; only the adapter segment following lora_A/lora_B is removed.
        a = TRAINER.adapter_tensor_digest([("base_model.model.default.q_proj.lora_A.weight", "bfloat16", (1,), b"\x01")])
        b = TRAINER.adapter_tensor_digest([("base_model.model.q_proj.lora_A.weight", "bfloat16", (1,), b"\x01")])
        self.assertNotEqual(a, b)


class ParentUpdateReceiptTests(unittest.TestCase):
    def _receipt(self, **overrides):
        h = lambda seed: __import__("hashlib").sha256(seed).hexdigest()
        loaded = h(b"parent-tensor-state")
        receipt = {
            "protocolVersion": TRAINER.PARENT_TENSOR_DIGEST_PROTOCOL,
            "parentWeightSha256": "36fd8741c18e1a1478629473c7701584e8e9bc92f890eeedf3effff5d3638528",
            "parentConfigSha256": "edf24b93506b19ea31631fe10020918185b5efca36800084879694e651deb352",
            "trainingContractSha256": h(b"child-contract"),
            "childWeightSha256": h(b"child-weights"),
            "expectedParentTensorSha256": loaded,
            "loadedInitialTensorSha256": loaded,
            "finalTensorSha256": h(b"child-tensor-state"),
            "reloadedTensorSha256": h(b"child-tensor-state"),
            "optimizerUpdates": 42,
            "optimizer": "reset",
            "baseUnchanged": True,
            "savedReloadExact": True,
        }
        receipt.update(overrides)
        return receipt

    def test_a_valid_receipt_passes(self):
        TRAINER.assert_parent_update_receipt(self._receipt())

    def test_misloaded_parent_is_rejected(self):
        with self.assertRaises(ValueError):
            TRAINER.assert_parent_update_receipt(self._receipt(loadedInitialTensorSha256=__import__("hashlib").sha256(b"wrong").hexdigest()))

    def test_copied_parent_zero_movement_is_rejected(self):
        r = self._receipt()
        with self.assertRaises(ValueError):
            TRAINER.assert_parent_update_receipt(self._receipt(finalTensorSha256=r["loadedInitialTensorSha256"]))

    def test_zero_or_nonpositive_updates_rejected(self):
        for bad in (0, -1, True, "5"):
            with self.assertRaises(ValueError):
                TRAINER.assert_parent_update_receipt(self._receipt(optimizerUpdates=bad))

    def test_non_reset_optimizer_rejected(self):
        with self.assertRaises(ValueError):
            TRAINER.assert_parent_update_receipt(self._receipt(optimizer="resume"))

    def test_base_or_reload_evidence_must_hold(self):
        with self.assertRaises(ValueError):
            TRAINER.assert_parent_update_receipt(self._receipt(baseUnchanged=False))
        with self.assertRaises(ValueError):
            TRAINER.assert_parent_update_receipt(self._receipt(savedReloadExact=False))

    def test_child_file_identical_to_parent_rejected(self):
        r = self._receipt()
        with self.assertRaises(ValueError):
            TRAINER.assert_parent_update_receipt(self._receipt(childWeightSha256=r["parentWeightSha256"]))

    def test_missing_protocol_version_rejected(self):
        r = self._receipt(); del r["protocolVersion"]
        with self.assertRaises(ValueError):
            TRAINER.assert_parent_update_receipt(r)

    def test_reloaded_state_must_equal_final(self):
        with self.assertRaises(ValueError):
            TRAINER.assert_parent_update_receipt(self._receipt(reloadedTensorSha256=__import__("hashlib").sha256(b"drifted-reload").hexdigest()))

    def test_missing_reloaded_digest_rejected(self):
        r = self._receipt(); del r["reloadedTensorSha256"]
        with self.assertRaises(ValueError):
            TRAINER.assert_parent_update_receipt(r)

    def test_early_stop_helper_fails_on_misloaded_parent(self):
        TRAINER.assert_loaded_parent_matches_expected("a" * 64, "a" * 64)
        with self.assertRaises(RuntimeError):
            TRAINER.assert_loaded_parent_matches_expected("a" * 64, "b" * 64)


class SingleTrainableAdapterTests(unittest.TestCase):
    import types as _types

    def _model(self, trainable):
        _t = __import__("types")
        params = [(name, _t.SimpleNamespace(requires_grad=flag))
                  for name, flag in [("base_model.model.q_proj.lora_A.default.weight", trainable[0]),
                                     ("base_model.model.q_proj.lora_B.default.weight", trainable[1]),
                                     ("base_model.model.q_proj.base_layer.weight", False)]]
        return _t.SimpleNamespace(peft_config={"default": {}}, active_adapters=["default"],
                                  named_parameters=lambda: params)

    def test_all_trainable_lora_passes(self):
        TRAINER.assert_single_trainable_adapter(self._model((True, True)))

    def test_partially_frozen_parent_is_rejected(self):
        with self.assertRaises(RuntimeError):
            TRAINER.assert_single_trainable_adapter(self._model((True, False)))

    def test_no_lora_parameters_is_rejected(self):
        _t = __import__("types")
        model = _t.SimpleNamespace(peft_config={"default": {}}, active_adapters=["default"],
                                   named_parameters=lambda: [("base_model.model.q_proj.base_layer.weight", _t.SimpleNamespace(requires_grad=False))])
        with self.assertRaises(RuntimeError):
            TRAINER.assert_single_trainable_adapter(model)


_torch = _ensure_torch()


OPT_119 = {"microBatchSize": 1, "gradientAccumulationSteps": 8, "epochs": 3}


class DevelopmentCheckpointScheduleTests(unittest.TestCase):
    def test_updates_per_epoch_matches_the_s6_recipe(self):
        # 945 training rows, micro-batch 1, accumulation 8 -> ceil(945/8) = 119 updates/epoch.
        self.assertEqual(TRAINER.updates_per_epoch(945, 1, 8), 119)

    def test_valid_schedule_maps_targets_to_epoch_boundaries(self):
        planned = TRAINER.plan_development_checkpoints([119, 238, 357], OPT_119, 945)
        self.assertEqual(planned, [
            {"optimizerSteps": 119, "epoch": 1},
            {"optimizerSteps": 238, "epoch": 2},
            {"optimizerSteps": 357, "epoch": 3},
        ])

    def test_target_beyond_planned_updates_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "exceeds"):
            TRAINER.plan_development_checkpoints([119, 238, 357, 476], OPT_119, 945)

    def test_target_off_an_epoch_boundary_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "epoch boundary"):
            TRAINER.plan_development_checkpoints([120], OPT_119, 945)

    def test_non_increasing_targets_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "strictly increasing"):
            TRAINER.plan_development_checkpoints([238, 119], OPT_119, 945)

    def test_non_integer_bool_empty_and_nonpositive_targets_are_rejected(self):
        for bad in ([True], [0], [-119], ["119"], []):
            with self.assertRaises(ValueError):
                TRAINER.plan_development_checkpoints(bad, OPT_119, 945)


class RngNeutralityTests(unittest.TestCase):
    def test_python_random_is_neutral_across_a_checkpoint_block(self):
        random_mod = __import__("random")
        random_mod.seed(1234)
        _ = [random_mod.random() for _ in range(3)]
        with_block = None
        # baseline: no block
        state = random_mod.getstate()
        baseline = [random_mod.random() for _ in range(3)]
        random_mod.setstate(state)
        with TRAINER.rng_neutral(_torch):
            _ = [random_mod.random() for _ in range(10)]  # consume inside the block
        after = [random_mod.random() for _ in range(3)]
        self.assertEqual(baseline, after)

    def test_torch_global_and_generator_streams_are_neutral(self):
        _torch.manual_seed(99)
        gen = _torch.Generator().manual_seed(7)
        # baseline continuation captured, then rolled back
        gstate = _torch.get_rng_state()
        genstate = gen.get_state()
        base_global = _torch.rand(4)
        base_gen = _torch.rand(4, generator=gen)
        _torch.set_rng_state(gstate)
        gen.set_state(genstate)
        with TRAINER.rng_neutral(_torch, gen):
            _ = _torch.rand(17)
            _ = _torch.rand(23, generator=gen)
        self.assertTrue(_torch.equal(_torch.rand(4), base_global))
        self.assertTrue(_torch.equal(_torch.rand(4, generator=gen), base_gen))


class RngSerdeTests(unittest.TestCase):
    def test_serialize_deserialize_reproduces_subsequent_draws(self):
        random_mod = __import__("random")
        random_mod.seed(2024)
        _torch.manual_seed(2024)
        gen = _torch.Generator().manual_seed(55)
        _ = _torch.rand(5, generator=gen)  # advance the generator off its seed position
        state = TRAINER.capture_rng_state(_torch, gen)
        expected_py = [random_mod.random() for _ in range(3)]
        expected_global = _torch.rand(3)
        expected_gen = _torch.rand(3, generator=gen)
        # round-trip the snapshot through JSON-safe form, then restore and redraw
        data = TRAINER.serialize_rng_state(_torch, state)
        import json as _json
        restored = TRAINER.deserialize_rng_state(_torch, _json.loads(_json.dumps(data)))
        TRAINER.restore_rng_state(_torch, restored, gen)
        self.assertEqual([random_mod.random() for _ in range(3)], expected_py)
        self.assertTrue(_torch.equal(_torch.rand(3), expected_global))
        self.assertTrue(_torch.equal(_torch.rand(3, generator=gen), expected_gen))

    def test_save_and_load_rng_state_file_round_trips(self):
        _torch.manual_seed(5)
        gen = _torch.Generator().manual_seed(6)
        state = TRAINER.capture_rng_state(_torch, gen)
        expected = _torch.rand(3, generator=gen)
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "rng-state.json"
            TRAINER.save_rng_state_file(_torch, path, state)
            loaded = TRAINER.load_rng_state_file(_torch, path)
        gen2 = _torch.Generator()
        TRAINER.restore_rng_state(_torch, loaded, gen2)
        self.assertTrue(_torch.equal(_torch.rand(3, generator=gen2), expected))




class DevelopmentCheckpointPreflightTests(unittest.TestCase):
    def _contract_with_schedule(self, schedule):
        contract = StageZeroTrainerTests()._contract("amos-system-competence-sft", 1)
        contract["recipe"]["optimization"].update(OPT_119)
        contract["recipe"]["developmentCheckpoints"] = schedule
        contract["dataset"] = {"trainingFile": {"rows": 945}}
        contract["digest"] = TRAINER.digest_value({k: v for k, v in contract.items() if k != "digest"})
        return contract

    def test_valid_fixed_recipe_schedule_passes_early_contract_validation(self):
        TRAINER.validate_contract(self._contract_with_schedule([119, 238, 357]))

    def test_invalid_schedule_is_rejected_before_run_or_model_loading(self):
        for schedule in ([120], [True], [476], [238, 119]):
            with self.subTest(schedule=schedule), self.assertRaises(ValueError):
                TRAINER.validate_contract(self._contract_with_schedule(schedule))


class Qwen4MoeTrainerTests(unittest.TestCase):
    """Qwen4-35B-A3B chat-template, scope, tokenizer, and quantization contracts.

    The historical Qwen3.8-27B behavior must stay byte-identical: the fake
    tokenizers below carry no Qwen4 template source, so they must keep receiving
    enable_thinking=False + reasoning_effort="low".
    """

    class Qwen4Tokenizer(FakeTokenizer):
        """Mimics the pinned Qwen4 chat_template.jinja thinking guard."""

        chat_template = (
            "jinja header\n"
            '{% if not enable_thinking and reasoning_effort == "low" %}'
            '{{ raise "Conflicting thinking settings: enable_thinking=false '
            'with reasoning_effort=low." }}{% endif %}'
        )

        def __init__(self):
            self.calls = []

        def apply_chat_template(self, messages, **kwargs):
            self.calls.append(dict(kwargs))
            if kwargs.get("enable_thinking") is False and kwargs.get("reasoning_effort") == "low":
                raise ValueError(
                    "Conflicting thinking settings: enable_thinking=false with reasoning_effort=low."
                )
            if len(messages) == 2 and kwargs.get("add_generation_prompt"):
                return [10, 11, 12]
            if len(messages) == 3 and not kwargs.get("add_generation_prompt"):
                return [10, 11, 12, 20, 21]
            raise AssertionError("unexpected chat-template call")

    class StringifiedToolCallTokenizer(FakeTokenizer):
        """Records the messages it renders so argument normalization is observable."""

        def __init__(self):
            self.received = []

        def apply_chat_template(self, messages, **kwargs):
            self.received.append(messages)
            if len(messages) == 2 and kwargs.get("add_generation_prompt"):
                return [10, 11, 12]
            if len(messages) == 3 and not kwargs.get("add_generation_prompt"):
                return [10, 11, 12, 20, 21]
            raise AssertionError("unexpected chat-template call")

    def _row_with_tool_call(self):
        return {
            "messages": [
                {"role": "system", "content": "system"},
                {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call-1",
                            "type": "function",
                            "function": {
                                "name": "reserve_order",
                                "arguments": '{"sku": "A-1", "qty": 2}',
                            },
                        }
                    ],
                },
                {"role": "assistant", "content": "target"},
            ],
            "metadata": {"exampleId": "tool-call-1"},
        }

    def test_qwen4_template_renders_with_reasoning_effort_off(self):
        tokenizer = self.Qwen4Tokenizer()
        encoded = TRAINER.encode_example(tokenizer, ROW, 32)
        self.assertEqual(encoded["labels"][-2:], [20, 21])
        self.assertTrue(tokenizer.calls)
        self.assertTrue(
            all(
                call.get("enable_thinking") is False
                and call.get("reasoning_effort") == "off"
                for call in tokenizer.calls
            )
        )

    def test_non_qwen4_tokenizer_keeps_historical_low_reasoning_effort(self):
        tokenizer = ToolKwargSpyTokenizer()
        TRAINER.encode_example(tokenizer, ROW, 32)
        self.assertFalse(getattr(tokenizer, "saw_tools_kwarg", False))

    def test_stringified_tool_call_arguments_are_parsed_before_render(self):
        tokenizer = self.StringifiedToolCallTokenizer()
        TRAINER.encode_example(tokenizer, self._row_with_tool_call(), 32)
        self.assertTrue(tokenizer.received)
        for messages in tokenizer.received:
            for message in messages:
                for tool_call in message.get("tool_calls") or []:
                    arguments = tool_call["function"]["arguments"]
                    self.assertIsInstance(arguments, dict)
                    self.assertEqual(arguments, {"sku": "A-1", "qty": 2})

    def test_metadata_reasoning_effort_overrides_are_honored(self):
        row = {
            **ROW,
            "metadata": {"exampleId": "example-thinking", "enableThinking": True, "reasoningEffort": "high"},
        }
        kwargs = TRAINER._thinking_kwargs(FakeTokenizer(), row)
        self.assertEqual(kwargs, {"enable_thinking": True, "reasoning_effort": "high"})
        qwen4 = TRAINER._thinking_kwargs(self.Qwen4Tokenizer(), {"metadata": {"enableThinking": True, "reasoningEffort": "xhigh"}})
        self.assertEqual(qwen4, {"enable_thinking": True, "reasoning_effort": "xhigh"})

    def test_default_thinking_kwargs_match_the_pinned_line(self):
        self.assertEqual(
            TRAINER._thinking_kwargs(FakeTokenizer(), ROW),
            {"enable_thinking": False, "reasoning_effort": "low"},
        )
        self.assertEqual(
            TRAINER._thinking_kwargs(self.Qwen4Tokenizer(), ROW),
            {"enable_thinking": False, "reasoning_effort": "off"},
        )

    def test_load_pinned_tokenizer_prefers_the_tokenizer_compat_subfolder(self):
        import sys
        import types

        captured = {}

        class FakeAutoTokenizer:
            @staticmethod
            def from_pretrained(path, **kwargs):
                captured["path"] = path
                captured["kwargs"] = kwargs
                return "tokenizer"

        fake_transformers = types.ModuleType("transformers")
        fake_transformers.AutoTokenizer = FakeAutoTokenizer
        previous = sys.modules.get("transformers")
        sys.modules["transformers"] = fake_transformers
        try:
            with tempfile.TemporaryDirectory() as d:
                compat = Path(d) / "tokenizer-compat"
                compat.mkdir()
                (compat / "tokenizer_config.json").write_text("{}", encoding="utf-8")
                self.assertEqual(TRAINER.load_pinned_tokenizer(Path(d)), "tokenizer")
                self.assertEqual(captured["kwargs"], {"subfolder": "tokenizer-compat", "local_files_only": True})
                captured.clear()
                plain = Path(d) / "plain"
                plain.mkdir()
                self.assertEqual(TRAINER.load_pinned_tokenizer(plain), "tokenizer")
                self.assertEqual(captured["kwargs"], {"local_files_only": True})
                self.assertNotIn("subfolder", captured["kwargs"])
        finally:
            if previous is None:
                del sys.modules["transformers"]
            else:
                sys.modules["transformers"] = previous

    def test_build_quantization_config_keeps_qwen4_non_language_modules_in_bf16(self):
        import sys
        import types

        captured = {}

        class FakeBitsAndBytesConfig:
            def __init__(self, **kwargs):
                captured.update(kwargs)

        fake_transformers = types.ModuleType("transformers")
        fake_transformers.BitsAndBytesConfig = FakeBitsAndBytesConfig
        previous = sys.modules.get("transformers")
        sys.modules["transformers"] = fake_transformers
        try:
            config = TRAINER.build_quantization_config(
                __import__("types").SimpleNamespace(bfloat16="bf16"),
                "Qwen4MoeForConditionalGeneration",
            )
            self.assertIsInstance(config, FakeBitsAndBytesConfig)
            self.assertEqual(
                captured["llm_int8_skip_modules"],
                ["visual", "lm_head", "gate", "shared_expert_gate", "attn_hyper_connection", "mlp_hyper_connection"],
            )
            captured.clear()
            TRAINER.build_quantization_config(
                __import__("types").SimpleNamespace(bfloat16="bf16"),
                "Qwen3_5ForConditionalGeneration",
            )
            self.assertIsNone(captured["llm_int8_skip_modules"])
        finally:
            if previous is None:
                del sys.modules["transformers"]
            else:
                sys.modules["transformers"] = previous

    def test_assert_adapter_scope_rejects_moe_routers_and_mtp(self):
        import types as _t

        def _model(names):
            return _t.SimpleNamespace(
                named_parameters=lambda: [
                    (name, _t.SimpleNamespace(requires_grad=flag)) for name, flag in names
                ]
            )

        TRAINER.assert_adapter_scope(
            _model([("base_model.model.q_proj.lora_A.default.weight", True)])
        )
        for forbidden in (
            "model.visual.blocks.0.lora_A.default.weight",
            "visual.blocks.0.lora_A.default.weight",
            "model.mtp.layers.0.lora_A.default.weight",
            "mtp.layers.0.lora_A.default.weight",
            "model.language_model.layers.0.mlp.gate.lora_A.default.weight",
            "model.language_model.layers.0.mlp.shared_expert_gate.lora_A.default.weight",
        ):
            with self.subTest(forbidden=forbidden):
                with self.assertRaises(RuntimeError):
                    TRAINER.assert_adapter_scope(_model([(forbidden, True)]))

    def test_validate_contract_rejects_model_class_base_architecture_mismatch(self):
        contract = StageZeroTrainerTests()._contract("pipeline-and-lineage-proof", 0)
        contract["recipe"]["modelClass"] = "Qwen3_5ForConditionalGeneration"
        contract["base"] = {"architecture": "Qwen4MoeForConditionalGeneration"}
        contract["digest"] = TRAINER.digest_value({k: v for k, v in contract.items() if k != "digest"})
        with self.assertRaises(ValueError):
            TRAINER.validate_contract(contract)
        contract["base"] = {"architecture": "Qwen3_5ForConditionalGeneration"}
        contract["digest"] = TRAINER.digest_value({k: v for k, v in contract.items() if k != "digest"})
        TRAINER.validate_contract(contract)

    def test_build_device_map_omits_qwen4_no_placement_params_only(self):
        import contextlib
        import sys
        import types

        class FakeModule:
            def __init__(self, children=None, params=None, buffers=None):
                self._children = children or {}
                self._params = params or {}
                self._buffers = buffers or {}

            def named_children(self):
                return list(self._children.items())

            def named_parameters(self, recurse=True):
                items = list(self._params.items())
                if recurse:
                    for child_name, child in self._children.items():
                        for p_name, p_val in child.named_parameters(recurse=True):
                            items.append((f"{child_name}.{p_name}", p_val))
                return items

            def named_buffers(self, recurse=True):
                items = list(self._buffers.items())
                if recurse:
                    for child_name, child in self._children.items():
                        for b_name, b_val in child.named_buffers(recurse=True):
                            items.append((f"{child_name}.{b_name}", b_val))
                return items

        class FakeQwen4Model(FakeModule):
            _no_placement_params = ["ple.ple_embedding.ngram_embedding.weight"]

            def __init__(self, _config):
                ngram_emb = FakeModule(params={"weight": object()})
                ple_emb = FakeModule(
                    children={"ngram_embedding": ngram_emb},
                    buffers={"layer_multipliers": object()},
                )
                ple = FakeModule(
                    children={"ple_embedding": ple_emb, "key_proj": FakeModule(params={"weight": object()})}
                )
                layer1 = FakeModule(
                    children={"mlp": FakeModule(params={"weight": object()}), "ple": ple}
                )
                layer0 = FakeModule(children={"mlp": FakeModule(params={"weight": object()})})
                layers = FakeModule(children={"0": layer0, "1": layer1})
                lm = FakeModule(children={"layers": layers})
                super().__init__(
                    children={"model": FakeModule(children={"language_model": lm, "visual": FakeModule(params={"weight": object()})}), "lm_head": FakeModule(params={"weight": object()})}
                )

        fake_torch = types.SimpleNamespace(device=lambda _name: contextlib.nullcontext())
        fake_transformers = types.ModuleType("transformers")
        fake_transformers.AutoConfig = types.SimpleNamespace(from_pretrained=lambda *a, **k: object())

        prev_tf = sys.modules.get("transformers")
        sys.modules["transformers"] = fake_transformers
        try:
            self.assertEqual(
                TRAINER.build_device_map(fake_torch, FakeQwen4Model, Path("/tmp"), "Qwen3_5ForConditionalGeneration"),
                {"": 0},
            )
            dm = TRAINER.build_device_map(fake_torch, FakeQwen4Model, Path("/tmp"), "Qwen4MoeForConditionalGeneration")
            self.assertEqual(set(dm.values()), {0})
            self.assertNotIn("", dm)
            self.assertIn("lm_head", dm)
            self.assertIn("model.visual", dm)
            self.assertIn("model.language_model.layers.0", dm)
            self.assertIn("model.language_model.layers.1.mlp", dm)
            self.assertIn("model.language_model.layers.1.ple.key_proj", dm)
            self.assertIn("model.language_model.layers.1.ple.ple_embedding.layer_multipliers", dm)
            self.assertFalse(any("ngram_embedding" in k for k in dm))
        finally:
            if prev_tf is None:
                del sys.modules["transformers"]
            else:
                sys.modules["transformers"] = prev_tf

    def test_prepare_base_model_for_training_keeps_qwen4_bf16_weights_frozen_without_fp32_upcast(self):
        import types

        class FakeParam:
            def __init__(self, dtype):
                self.dtype = dtype
                self.requires_grad = True
                self.cast_calls = []

            @property
            def data(self):
                return self

            def to(self, dtype):
                self.cast_calls.append(dtype)
                self.dtype = dtype
                return self

        class FakeModel:
            def __init__(self):
                self._params = [FakeParam("bf16"), FakeParam("bf16")]
                self.input_grads = False
                self.ckpt_kwargs = None

            def parameters(self):
                return list(self._params)

            def enable_input_require_grads(self):
                self.input_grads = True

            def gradient_checkpointing_enable(self, gradient_checkpointing_kwargs=None):
                self.ckpt_kwargs = gradient_checkpointing_kwargs

        fake_torch = types.SimpleNamespace(
            cuda=types.SimpleNamespace(is_available=lambda: False, empty_cache=lambda: None)
        )
        peft_called = []

        def fake_peft_prep(model, use_gradient_checkpointing=True):
            peft_called.append(use_gradient_checkpointing)
            return model

        # Qwen3.5 delegates to PEFT prepare_model_for_kbit_training unchanged
        m35 = FakeModel()
        TRAINER.prepare_base_model_for_training(
            m35, "Qwen3_5ForConditionalGeneration", True, fake_torch, fake_peft_prep
        )
        self.assertEqual(peft_called, [True])

        # Qwen4 freezes all weights, does NOT cast bf16 -> fp32, and enables non-reentrant checkpointing
        peft_called.clear()
        m4 = FakeModel()
        TRAINER.prepare_base_model_for_training(
            m4, "Qwen4MoeForConditionalGeneration", True, fake_torch, fake_peft_prep
        )
        self.assertEqual(peft_called, [])
        self.assertTrue(all(not p.requires_grad for p in m4._params))
        self.assertTrue(all(p.cast_calls == [] for p in m4._params))
        self.assertTrue(m4.input_grads)
        self.assertEqual(m4.ckpt_kwargs, {"use_reentrant": False})

    def test_validate_dataset_accepts_within_family_episode_disjoint_safeguard(self):
        manifest = {
            "schema": TRAINER.DATASET_SCHEMA,
            "status": "qualified",
            "splitUnit": "within-family",
            "safeguards": {
                "publicBenchmarksExcluded": True,
                "trainingApprovalRequired": True,
                "sourceSplitsDisjointByMissionFamily": False,
                "sourceSplitsDisjointByEpisode": True,
            },
        }
        manifest["digest"] = TRAINER.digest_value(manifest)
        contract = {
            "dataset": {
                "manifestDigest": manifest["digest"],
                "safeguards": dict(manifest["safeguards"]),
            }
        }
        TRAINER.validate_dataset(manifest, contract)
        # Still fails closed if sourceSplitsDisjointByEpisode is missing/false
        bad = dict(manifest)
        del bad["digest"]
        bad["safeguards"] = dict(manifest["safeguards"], sourceSplitsDisjointByEpisode=False)
        bad["digest"] = TRAINER.digest_value(bad)
        bad_contract = {"dataset": {"manifestDigest": bad["digest"], "safeguards": dict(bad["safeguards"])}}
        with self.assertRaises(ValueError):
            TRAINER.validate_dataset(bad, bad_contract)

    def test_validate_contract_accepts_anchored_dpo_and_rejects_unbound_preference_file(self):
        def make_contract(**overrides):
            contract = {
                "schema": "amos.qwen-adapter-training-contract",
                "version": 1,
                "id": "contract-under-test",
                "purpose": "amos-system-competence-sft",
                "qualityClaimAllowed": False,
                "promotionAllowed": False,
                "recipe": {
                    "stage": 1,
                    "optimization": {"loss": "assistant-tokens-only"},
                    "includeVisionTowerInAdapter": False,
                },
                "selection": {"trainerMayNotSelect": True},
                "execution": {"liveInferenceEndpointMutable": False, "torchNativeJitDisabled": True},
            }
            contract.update(overrides)
            contract["digest"] = TRAINER.digest_value({k: v for k, v in contract.items() if k != "digest"})
            return contract

        pref_contract = make_contract(
            dataset={
                "preferenceTrainingFile": {
                    "path": "training.preference.jsonl",
                    "sha256": "a" * 64,
                    "rows": 320,
                }
            },
            recipe={
                "stage": 1,
                "optimization": {"loss": "assistant-tokens-only"},
                "includeVisionTowerInAdapter": False,
                "preferenceOptimization": {
                    "method": "anchored-dpo",
                    "epochs": 1,
                    "beta": 0.1,
                    "anchorWeight": 0.25,
                    "learningRate": 2e-5,
                    "microBatchSize": 1,
                    "gradientAccumulationSteps": 8,
                },
            },
        )
        TRAINER.validate_contract(pref_contract)

        missing_file = make_contract(
            recipe={
                "stage": 1,
                "optimization": {"loss": "assistant-tokens-only"},
                "includeVisionTowerInAdapter": False,
                "preferenceOptimization": {
                    "method": "anchored-dpo",
                    "epochs": 1,
                    "beta": 0.1,
                    "anchorWeight": 0.25,
                    "learningRate": 2e-5,
                    "microBatchSize": 1,
                    "gradientAccumulationSteps": 8,
                },
            },
        )
        with self.assertRaises(ValueError):
            TRAINER.validate_contract(missing_file)

    def test_encode_preference_pair_and_anchored_dpo_gradients_match_finite_difference(self):
        pair = {
            "prompt": [
                {"role": "system", "content": "system"},
                {"role": "user", "content": "user"},
            ],
            "chosen": [{"role": "assistant", "content": "good"}],
            "rejected": [{"role": "assistant", "content": "bad"}],
            "metadata": {"exampleId": "pref-1"},
        }
        encoded = TRAINER.encode_preference_pair(FakeTokenizer(), pair, maximum_tokens=64)
        self.assertEqual(encoded["chosen"]["labels"][:3], [-100, -100, -100])
        self.assertEqual(encoded["chosen"]["labels"][3:], [20, 21])

        with self.assertRaises(ValueError):
            TRAINER.encode_preference_pair(
                FakeTokenizer(),
                {**pair, "rejected": [{"role": "assistant", "content": "good"}]},
                maximum_tokens=64,
            )

        import math

        def objective(sw, sl, ref_w=-5.0, ref_l=-6.0, tw=10, beta=0.1, anchor=0.25):
            m = beta * ((sw - ref_w) - (sl - ref_l))
            dpo = math.log1p(math.exp(-m)) if m >= 0 else -m + math.log1p(math.exp(m))
            return dpo - anchor * (sw / tw)

        sw, sl = -4.2, -5.8
        gc, gr, dpo_loss, margin = TRAINER.anchored_dpo_pair_gradients(
            chosen_logp=sw,
            rejected_logp=sl,
            ref_chosen_logp=-5.0,
            ref_rejected_logp=-6.0,
            chosen_tokens=10,
            beta=0.1,
            anchor_weight=0.25,
        )
        eps = 1e-6
        fd_c = (objective(sw + eps, sl) - objective(sw - eps, sl)) / (2 * eps)
        fd_r = (objective(sw, sl + eps) - objective(sw, sl - eps)) / (2 * eps)
        self.assertAlmostEqual(gc, fd_c, places=6)
        self.assertAlmostEqual(gr, fd_r, places=6)
        self.assertGreater(margin, 0.0)
        self.assertGreater(dpo_loss, 0.0)

        # Length-normalized DPO finite-difference check (eliminates DPO length bias when T_w != T_l)
        def norm_objective(sw_v, sl_v, ref_w=-20.0, ref_l=-10.0, tw=40, tl=15, beta=0.1, anchor=0.25):
            m = beta * (((sw_v - ref_w) / tw) - ((sl_v - ref_l) / tl))
            dpo = math.log1p(math.exp(-m)) if m >= 0 else -m + math.log1p(math.exp(m))
            return dpo - anchor * (sw_v / tw)

        sw_n, sl_n = -18.4, -10.8
        gc_n, gr_n, dpo_n, margin_n = TRAINER.anchored_dpo_pair_gradients(
            chosen_logp=sw_n,
            rejected_logp=sl_n,
            ref_chosen_logp=-20.0,
            ref_rejected_logp=-10.0,
            chosen_tokens=40,
            rejected_tokens=15,
            beta=0.1,
            anchor_weight=0.25,
            length_normalized=True,
        )
        fd_cn = (norm_objective(sw_n + eps, sl_n) - norm_objective(sw_n - eps, sl_n)) / (2 * eps)
        fd_rn = (norm_objective(sw_n, sl_n + eps) - norm_objective(sw_n, sl_n - eps)) / (2 * eps)
        self.assertAlmostEqual(gc_n, fd_cn, places=6)
        self.assertAlmostEqual(gr_n, fd_rn, places=6)
        self.assertGreater(margin_n, 0.0)
        self.assertGreater(dpo_n, 0.0)

    def test_digest_value_matches_ecmascript_small_learning_rate_floats(self):
        # JS JSON.stringify({lr: 2e-5, micro: 1e-6, tiny: 1e-7}) == '{"lr":0.00002,"micro":0.000001,"tiny":1e-7}'
        import hashlib
        expected = hashlib.sha256(b'{"lr":0.00002,"micro":0.000001,"tiny":1e-7}').hexdigest()
        self.assertEqual(TRAINER.digest_value({"tiny": 1e-7, "lr": 2e-5, "micro": 1e-6}), expected)


if __name__ == "__main__":
    unittest.main()
