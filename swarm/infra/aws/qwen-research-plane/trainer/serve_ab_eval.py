#!/usr/bin/env python3
"""Paired Base-vs-Adapter OpenAI-compatible evaluation server for Qwen4-35B-A3B.

Loads the exact pinned Qwen4-35B-A3B base model + trained PEFT LoRA adapter once
using train_stage0's exact loader, device_map, and chat template, then serves:
  - model="qwen4-35b-a3b-base"       (adapter disabled via model.disable_adapter())
  - model="qwen4-35b-a3b-stage1-r32" (adapter active)
on 127.0.0.1:8000 for balanced A/B grading with gradeCurriculum.js.
"""

import json
import os
import re
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0, "/opt/amos")
import torch
from peft import PeftModel
import train_stage0 as trainer

BASE_MODEL_ID = os.environ.get("AMOS_EVAL_BASE_MODEL_ID", "qwen4-35b-a3b-base")
ADAPTER_MODEL_ID = os.environ.get("AMOS_EVAL_ADAPTER_MODEL_ID", "qwen4-35b-a3b-stage1-r32")
BASE_DIR = Path(os.environ.get("AMOS_EVAL_BASE_DIR", "/work/stage0/base-model/Qwen__Qwen4-35B-A3B"))
ADAPTER_DIR = Path(os.environ.get("AMOS_EVAL_ADAPTER_DIR", "/work/stage0/adapter"))
PORT = int(os.environ.get("AMOS_EVAL_PORT", "8000"))

THINK_RE = re.compile(r"^\s*<think>(.*?)</think>\s*", re.DOTALL)


def find_base_snapshot(base_dir: Path) -> Path:
    if (base_dir / "model.safetensors.index.json").is_file():
        return base_dir
    for root in (Path("/work/stage0/base-model"), Path("/home/trainer/.cache/huggingface")):
        if root.exists():
            for candidate in sorted(root.rglob("model.safetensors.index.json")):
                return candidate.parent
    raise FileNotFoundError(f"Could not locate base model snapshot under /work/stage0/base-model or HF cache")


def load_models():
    snapshot = find_base_snapshot(BASE_DIR)
    print(f"[eval-server] Loading tokenizer from {snapshot}", flush=True)
    tokenizer = trainer.load_pinned_tokenizer(snapshot)
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token

    arch = trainer.QWEN4_MOE_ARCHITECTURE
    quantization = trainer.build_quantization_config(torch, arch)
    model_class = trainer.resolve_model_class(arch)
    device_map = trainer.build_device_map(torch, model_class, snapshot, arch)

    print(f"[eval-server] Loading base model ({arch}) with device_map keys={len(device_map)}", flush=True)
    t0 = time.time()
    base_model = model_class.from_pretrained(
        snapshot,
        local_files_only=True,
        quantization_config=quantization,
        device_map=device_map,
        dtype=torch.bfloat16,
        attn_implementation="sdpa",
    )
    print(f"[eval-server] Base model loaded in {time.time() - t0:.1f}s; attaching adapter from {ADAPTER_DIR}", flush=True)
    model = PeftModel.from_pretrained(base_model, ADAPTER_DIR, is_trainable=False)
    model.eval()
    model.config.use_cache = True
    print(f"[eval-server] Ready on http://127.0.0.1:{PORT}/v1 serving [{BASE_MODEL_ID}, {ADAPTER_MODEL_ID}]", flush=True)
    return tokenizer, model


TOKENIZER, MODEL = load_models()
GEN_LOCK = threading.Lock()


def generate_chat(body: dict) -> dict:
    model_id = body.get("model")
    if model_id not in (BASE_MODEL_ID, ADAPTER_MODEL_ID):
        raise ValueError(f"Unknown model {model_id!r}")

    messages = body.get("messages") or []
    tools = body.get("tools") or None
    max_tokens = int(body.get("max_tokens") or body.get("max_completion_tokens") or 1024)
    temperature = float(body.get("temperature", 0.2))
    seed = body.get("seed")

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
    if temperature > 0:
        gen_kwargs["do_sample"] = True
        gen_kwargs["temperature"] = temperature
        gen_kwargs["top_p"] = 0.95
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
            else:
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

    prompt_len = int(input_ids.shape[1])
    comp_len = int(new_tokens.shape[0])
    finish_reason = "length" if comp_len >= max_tokens else "stop"
    print(
        f"[eval-server] model={model_id} prompt={prompt_len} out={comp_len} "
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
        "model": model_id,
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
        if self.path in ("/v1/models", "/models", "/healthz"):
            self._send(
                200,
                {
                    "object": "list",
                    "data": [
                        {"id": BASE_MODEL_ID, "object": "model"},
                        {"id": ADAPTER_MODEL_ID, "object": "model"},
                    ],
                },
            )
            return
        self._send(404, {"error": "not found"})

    def do_POST(self):
        if self.path in ("/v1/chat/completions", "/chat/completions"):
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            try:
                result = generate_chat(body)
                self._send(200, result)
            except Exception as exc:
                import traceback
                traceback.print_exc()
                self._send(500, {"error": {"message": str(exc)}})
            return
        self._send(404, {"error": "not found"})


if __name__ == "__main__":
    HTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
