#!/usr/bin/env python3
"""Hardened Paired Base-vs-Adapter OpenAI-compatible evaluation server for Qwen4-35B-A3B.

Serves both:
  - model="qwen4-35b-a3b-base"              (adapter disabled via model.disable_adapter())
  - model=<AMOS_EVAL_ADAPTER_MODEL_ID>      (candidate PEFT LoRA adapter active)
from the exact same loaded NF4/BF16 model weights on 0.0.0.0:8000 for zero-confound
head-to-head evaluation across AMOS blind holdouts, HumanEval, MBPP-Sanitized, GSM8K,
MMLU-Pro, IFEval, and Harbor coding benchmarks.
"""

from __future__ import annotations

import json
import os
import re
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, "/opt/amos")
import torch  # noqa: E402
from peft import PeftModel  # noqa: E402
import train_stage0 as trainer  # noqa: E402

BASE_MODEL_ID = os.environ.get("AMOS_EVAL_BASE_MODEL_ID", "qwen4-35b-a3b-base")
ADAPTER_MODEL_ID = os.environ.get("AMOS_EVAL_ADAPTER_MODEL_ID", "qwen4-35b-a3b-stage1-5-r16")
SFT_ADAPTER_MODEL_ID = os.environ.get("AMOS_EVAL_SFT_ADAPTER_MODEL_ID", "").strip()
BASE_DIR = Path(os.environ.get("AMOS_EVAL_BASE_DIR", "/work/stage0/base-model/Qwen__Qwen4-35B-A3B"))
ADAPTER_DIR = Path(os.environ.get("AMOS_EVAL_ADAPTER_DIR", "/work/stage0/adapter"))
SFT_ADAPTER_DIR_RAW = os.environ.get("AMOS_EVAL_SFT_ADAPTER_DIR", "").strip()
SFT_ADAPTER_DIR = Path(SFT_ADAPTER_DIR_RAW) if SFT_ADAPTER_DIR_RAW else None
PORT = int(os.environ.get("AMOS_EVAL_PORT", "8000"))

THINK_RE = re.compile(r"^\s*<think>(.*?)</think>\s*", re.DOTALL)


def find_base_snapshot(base_dir: Path) -> Path:
    if (base_dir / "model.safetensors.index.json").is_file():
        return base_dir
    for root in (Path("/work/stage0/base-model"), Path("/home/trainer/.cache/huggingface")):
        if root.exists():
            for candidate in sorted(root.rglob("model.safetensors.index.json")):
                return candidate.parent
    raise FileNotFoundError("Could not locate base model snapshot under /work/stage0/base-model or HF cache")


def normalize_messages(raw_messages: list) -> list:
    out = []
    for msg in raw_messages or []:
        if not isinstance(msg, dict):
            continue
        copy = dict(msg)
        content = copy.get("content")
        if isinstance(content, list):
            parts = []
            for item in content:
                if isinstance(item, dict):
                    if item.get("type") in ("text", "input_text", None) and "text" in item:
                        parts.append(str(item["text"]))
                elif isinstance(item, str):
                    parts.append(item)
            copy["content"] = "\n".join(parts)
        elif content is None and "tool_calls" not in copy:
            copy["content"] = ""
        out.append(copy)
    return out


def load_models():
    snapshot = find_base_snapshot(BASE_DIR)
    print(f"[eval-server-v2] Loading tokenizer from {snapshot}", flush=True)
    tokenizer = trainer.load_pinned_tokenizer(snapshot)
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token

    arch = trainer.QWEN4_MOE_ARCHITECTURE
    quantization = trainer.build_quantization_config(torch, arch)
    model_class = trainer.resolve_model_class(arch)
    device_map = trainer.build_device_map(torch, model_class, snapshot, arch)

    print(f"[eval-server-v2] Loading base model ({arch}) with device_map keys={len(device_map)}", flush=True)
    t0 = time.time()
    base_model = model_class.from_pretrained(
        snapshot,
        local_files_only=True,
        low_cpu_mem_usage=True,
        quantization_config=quantization,
        device_map=device_map,
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
    )
    print(f"[eval-server-v2] Base model loaded in {time.time() - t0:.1f}s; attaching primary adapter from {ADAPTER_DIR}", flush=True)
    model = PeftModel.from_pretrained(base_model, ADAPTER_DIR, adapter_name="primary", is_trainable=False)
    served = [BASE_MODEL_ID, ADAPTER_MODEL_ID]
    has_sft = False
    if SFT_ADAPTER_MODEL_ID and SFT_ADAPTER_DIR and (SFT_ADAPTER_DIR / "adapter_model.safetensors").is_file():
        print(f"[eval-server-v2] Attaching post-SFT pre-DPO checkpoint adapter ({SFT_ADAPTER_MODEL_ID}) from {SFT_ADAPTER_DIR}", flush=True)
        model.load_adapter(str(SFT_ADAPTER_DIR), adapter_name="sft", is_trainable=False)
        model.set_adapter("primary")
        served.append(SFT_ADAPTER_MODEL_ID)
        has_sft = True
    model.eval()
    model.config.use_cache = True
    print(f"[eval-server-v2] Ready on http://0.0.0.0:{PORT}/v1 serving {served}", flush=True)
    return tokenizer, model, served, has_sft


TOKENIZER, MODEL, SERVED_MODELS, HAS_SFT_ADAPTER = load_models()
GEN_LOCK = threading.Lock()


def generate_chat(body: dict) -> dict:
    raw_model = str(body.get("model") or "")
    model_id = raw_model.split("/", 1)[-1] if raw_model.startswith("openai/") else raw_model
    if model_id not in SERVED_MODELS:
        raise ValueError(f"Unknown model {raw_model!r}; expected one of {SERVED_MODELS}")

    messages = normalize_messages(body.get("messages") or [])
    tools = body.get("tools") or None
    raw_max = body.get("max_tokens") if body.get("max_tokens") is not None else body.get("max_completion_tokens")
    max_tokens = max(16, min(4096, int(raw_max if raw_max is not None else 1536)))
    raw_temp = body.get("temperature")
    temperature = 0.0 if raw_temp is None else float(raw_temp)
    seed = body.get("seed")
    stop_arg = body.get("stop")
    stop_strings = [stop_arg] if isinstance(stop_arg, str) else (list(stop_arg) if isinstance(stop_arg, list) else [])

    prompt_ids = trainer._chat_template_input_ids(
        TOKENIZER,
        messages,
        add_generation_prompt=True,
        tools=tools,
        row={"messages": messages},
    )
    input_ids = torch.tensor([prompt_ids], dtype=torch.long, device="cuda:0")
    attention_mask = torch.ones_like(input_ids)

    gen_kwargs = {
        "input_ids": input_ids,
        "attention_mask": attention_mask,
        "max_new_tokens": max_tokens,
        "use_cache": True,
        "pad_token_id": TOKENIZER.pad_token_id,
        "eos_token_id": TOKENIZER.eos_token_id,
    }
    if temperature > 1e-6:
        gen_kwargs["do_sample"] = True
        gen_kwargs["temperature"] = temperature
        gen_kwargs["top_p"] = float(body.get("top_p") if body.get("top_p") is not None else 0.95)
    else:
        gen_kwargs["do_sample"] = False

    with GEN_LOCK:
        if seed is not None:
            torch.manual_seed(int(seed))
            torch.cuda.manual_seed_all(int(seed))
        t0 = time.time()
        with torch.inference_mode():
            if model_id == BASE_MODEL_ID:
                with MODEL.disable_adapter():
                    out_ids = MODEL.generate(**gen_kwargs)
            elif HAS_SFT_ADAPTER and model_id == SFT_ADAPTER_MODEL_ID:
                MODEL.set_adapter("sft")
                try:
                    out_ids = MODEL.generate(**gen_kwargs)
                finally:
                    MODEL.set_adapter("primary")
            else:
                MODEL.set_adapter("primary")
                out_ids = MODEL.generate(**gen_kwargs)
        elapsed = time.time() - t0

    new_tokens = out_ids[0, input_ids.shape[1] :]
    raw_text = TOKENIZER.decode(new_tokens, skip_special_tokens=True)
    reasoning = None
    content = raw_text
    match = THINK_RE.match(raw_text)
    if match:
        reasoning = match.group(1).strip() or None
        content = raw_text[match.end() :]

    stopped_early = False
    for s in stop_strings:
        if s and s in content:
            content = content.split(s, 1)[0]
            stopped_early = True

    prompt_len = int(input_ids.shape[1])
    comp_len = int(new_tokens.shape[0])
    finish_reason = "stop" if (stopped_early or comp_len < max_tokens) else "length"
    print(
        f"[eval-server-v2] model={model_id} prompt={prompt_len} out={comp_len} "
        f"tok/s={comp_len / max(elapsed, 1e-3):.1f} wall={elapsed:.2f}s finish={finish_reason}",
        flush=True,
    )
    message = {"role": "assistant", "content": content}
    if reasoning:
        message["reasoning_content"] = reasoning
    return {
        "id": f"chatcmpl-{uuid.uuid4().hex[:12]}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": raw_model or model_id,
        "choices": [{"index": 0, "message": message, "finish_reason": finish_reason}],
        "usage": {
            "prompt_tokens": prompt_len,
            "completion_tokens": comp_len,
            "total_tokens": prompt_len + comp_len,
        },
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def _send(self, code: int, payload: dict):
        data = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.split("?", 1)[0] in ("/v1/models", "/models", "/healthz", "/v1/healthz"):
            self._send(
                200,
                {
                    "object": "list",
                    "data": [
                        {"id": mid, "object": "model", "owned_by": "amos"}
                        for mid in SERVED_MODELS
                    ],
                },
            )
            return
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path.split("?", 1)[0] not in ("/v1/chat/completions", "/chat/completions"):
            self._send(404, {"error": f"unsupported path {self.path}"})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            resp = generate_chat(body)
            self._send(200, resp)
        except Exception as exc:  # noqa: BLE001
            print(f"[eval-server-v2] ERROR: {exc}", flush=True)
            self._send(400, {"error": {"message": str(exc), "type": "invalid_request_error"}})


if __name__ == "__main__":
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    server.serve_forever()
