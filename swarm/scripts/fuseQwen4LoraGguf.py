#!/usr/bin/env python3
"""Fuse Qwen4-35B-A3B (`qwen4exp`) linear-attention GGUF LoRA tensor pairs.

`llama-b12973` (`qwen4exp.cpp`) merges two linear-attention weight pairs that share
the same input vector on every recurrent DeltaNet layer (`blk.{il}`):
  1. `(blk.{il}.attn_qkv.weight, blk.{il}.attn_gate.weight)` -> `blk.{il}.attn_qkv_gate.weight`
  2. `(blk.{il}.ssm_beta.weight, blk.{il}.ssm_alpha.weight)` -> `blk.{il}.ssm_beta_alpha.weight`

Because `llama-adapter.h` scales each LoRA tensor by `alpha / rank` where `rank = lora_b->ne[0]`,
stacking two rank-`r` adapters into a rank-`2r` block-diagonal adapter halves `alpha / rank`;
multiplying both `A_fused` and `B_fused` by `sqrt(2)` preserves the exact PyTorch delta
`(alpha / r) * (B_1 A_1 x (+) B_2 A_2 x)` while keeping BF16 dynamic range balanced.
"""

from __future__ import annotations

import math
import re
import sys
from pathlib import Path

import gguf
import numpy as np
import torch

FUSION_PAIRS = (
    ("attn_qkv.weight", "attn_gate.weight", "attn_qkv_gate.weight"),
    ("ssm_beta.weight", "ssm_alpha.weight", "ssm_beta_alpha.weight"),
)
BLK_RE = re.compile(r"^blk\.(\d+)\.(.+)\.(lora_a|lora_b)$")


def read_tensor_f32(t: gguf.ReaderTensor) -> torch.Tensor:
    pt_shape = tuple(int(x) for x in reversed(t.shape))
    raw = bytearray(bytes(t.data))
    if t.tensor_type == gguf.GGMLQuantizationType.BF16:
        return torch.frombuffer(raw, dtype=torch.bfloat16).reshape(pt_shape).to(torch.float32)
    if t.tensor_type == gguf.GGMLQuantizationType.F16:
        return torch.frombuffer(raw, dtype=torch.float16).reshape(pt_shape).to(torch.float32)
    if t.tensor_type == gguf.GGMLQuantizationType.F32:
        return torch.frombuffer(raw, dtype=torch.float32).reshape(pt_shape).clone()
    deq = gguf.quants.dequantize(t.data, t.tensor_type)
    return torch.from_numpy(deq.reshape(pt_shape)).to(torch.float32)


def add_bf16_tensor(writer: gguf.GGUFWriter, name: str, t_f32: torch.Tensor) -> None:
    arr = np.ascontiguousarray(t_f32.detach().cpu().numpy(), dtype=np.float32)
    q = gguf.quants.quantize(arr, gguf.GGMLQuantizationType.BF16)
    writer.add_tensor(name, q, raw_dtype=gguf.GGMLQuantizationType.BF16)


def fuse_qwen4_lora_gguf(in_path: Path, out_path: Path) -> dict[str, int | float | str]:
    reader = gguf.GGUFReader(str(in_path))

    arch_field = reader.get_field("general.architecture")
    arch = str(bytes(arch_field.parts[arch_field.data[0]]).decode("utf-8")) if arch_field else "qwen4exp"
    alpha_field = reader.get_field("adapter.lora.alpha")
    if alpha_field is None:
        raise RuntimeError("Missing adapter.lora.alpha in input GGUF")
    lora_alpha = float(alpha_field.parts[alpha_field.data[0]][0])

    tensors: dict[str, torch.Tensor] = {}
    ordered_names: list[str] = []
    layers: set[int] = set()
    for t in reader.tensors:
        tensors[t.name] = read_tensor_f32(t)
        ordered_names.append(t.name)
        m = BLK_RE.match(t.name)
        if m:
            layers.add(int(m.group(1)))

    consumed: set[str] = set()
    fused_tensors: list[tuple[str, torch.Tensor]] = []
    fused_pair_count = 0
    gen = torch.Generator().manual_seed(20261212)

    for il in sorted(layers):
        for first_suf, second_suf, merged_suf in FUSION_PAIRS:
            a1_name = f"blk.{il}.{first_suf}.lora_a"
            b1_name = f"blk.{il}.{first_suf}.lora_b"
            a2_name = f"blk.{il}.{second_suf}.lora_a"
            b2_name = f"blk.{il}.{second_suf}.lora_b"
            if not all(n in tensors for n in (a1_name, b1_name, a2_name, b2_name)):
                continue

            a1, b1 = tensors[a1_name], tensors[b1_name]
            a2, b2 = tensors[a2_name], tensors[b2_name]
            r1, d_in1 = a1.shape
            d_out1, rb1 = b1.shape
            r2, d_in2 = a2.shape
            d_out2, rb2 = b2.shape
            if r1 != rb1 or r2 != rb2 or r1 != r2 or d_in1 != d_in2:
                raise RuntimeError(
                    f"Incompatible LoRA shapes at layer {il} ({first_suf} + {second_suf}): "
                    f"A1={tuple(a1.shape)} B1={tuple(b1.shape)} A2={tuple(a2.shape)} B2={tuple(b2.shape)}"
                )

            scale_comp = math.sqrt(2.0)
            a_fused = scale_comp * torch.cat([a1, a2], dim=0)
            b_fused = torch.zeros((d_out1 + d_out2, r1 + r2), dtype=torch.float32)
            b_fused[:d_out1, :r1] = scale_comp * b1
            b_fused[d_out1:, r1:] = scale_comp * b2

            # Verify exact algebraic equivalence under llama.cpp's (alpha / rank) scaling rule
            x = torch.randn((d_in1,), generator=gen, dtype=torch.float32)
            expected = torch.cat([
                (lora_alpha / r1) * (b1 @ (a1 @ x)),
                (lora_alpha / r2) * (b2 @ (a2 @ x)),
            ], dim=0)
            actual = (lora_alpha / (r1 + r2)) * (b_fused @ (a_fused @ x))
            max_err = float((expected - actual).abs().max().item())
            if max_err > 1e-4 * max(1.0, float(expected.abs().max().item())):
                raise RuntimeError(f"Fusion equivalence check failed at layer {il} ({merged_suf}): max_err={max_err}")

            consumed.update((a1_name, b1_name, a2_name, b2_name))
            fused_tensors.append((f"blk.{il}.{merged_suf}.lora_a", a_fused))
            fused_tensors.append((f"blk.{il}.{merged_suf}.lora_b", b_fused))
            fused_pair_count += 1

    writer = gguf.GGUFWriter(str(out_path), arch=arch)
    writer.add_type(gguf.GGUFType.ADAPTER)
    writer.add_string(gguf.Keys.Adapter.TYPE, "lora")
    writer.add_float32(gguf.Keys.Adapter.LORA_ALPHA, lora_alpha)

    kept_count = 0
    for name in ordered_names:
        if name in consumed:
            continue
        add_bf16_tensor(writer, name, tensors[name])
        kept_count += 1

    for name, tf in fused_tensors:
        add_bf16_tensor(writer, name, tf)

    writer.write_header_to_file()
    writer.write_kv_data_to_file()
    writer.write_tensors_to_file()
    writer.close()

    return {
        "architecture": arch,
        "loraAlpha": lora_alpha,
        "inputTensors": len(ordered_names),
        "fusedPairs": fused_pair_count,
        "outputTensors": kept_count + len(fused_tensors),
    }


def main() -> int:
    if len(sys.argv) != 3:
        print("Usage: fuseQwen4LoraGguf.py <input.raw.gguf> <output.fused.gguf>", file=sys.stderr)
        return 2
    summary = fuse_qwen4_lora_gguf(Path(sys.argv[1]), Path(sys.argv[2]))
    print(f"FUSED_QWEN4_LORA_GGUF: {summary}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
