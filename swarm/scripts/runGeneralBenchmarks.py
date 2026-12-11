#!/usr/bin/env python3
"""Canonical General-Intelligence, Coding, Math & Instruction-Following Paired A/B Suite.

Evaluates Base (`qwen4-35b-a3b-base`) vs. Stage-1.2 (`qwen4-35b-a3b-stage1-2-r32`)
head-to-head on identical official HuggingFace benchmark splits with balanced arm order
and greedy decoding (temperature=0.0):
  1. OpenAI HumanEval (`openai/openai_humaneval`, executable Python unit-test verification)
  2. GSM8K (`openai/gsm8k`, exact numerical multi-step mathematical reasoning)
  3. MMLU-Pro (`TIGER-Lab/MMLU-Pro`, 10-choice graduate reasoning stratified across 10 domains)
  4. Google IFEval (`google/IFEval`, deterministic multi-constraint instruction adherence)

Supports `--dry-run-load` to verify dataset schemas and verifiers locally before GPU launch.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def chat_completion(endpoint: str, model: str, prompt: str, max_tokens: int = 1024) -> dict[str, Any]:
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0.0,
        "max_tokens": max_tokens,
    }
    req = urllib.request.Request(
        f"{endpoint.rstrip('/')}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Authorization": "Bearer dummy"},
        method="POST",
    )
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=300) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    wall = time.time() - t0
    text = body["choices"][0]["message"]["content"]
    usage = body.get("usage") or {}
    return {
        "text": text,
        "wallSeconds": round(wall, 3),
        "completionTokens": int(usage.get("completion_tokens") or 0),
        "promptTokens": int(usage.get("prompt_tokens") or 0),
    }


# ---------------------------------------------------------------------------
# 1. OpenAI HumanEval
# ---------------------------------------------------------------------------
CODE_BLOCK_RE = re.compile(r"```(?:python|py)?\s*\n(.*?)```", re.DOTALL | re.IGNORECASE)


def _header_prefix_before_entry(prompt_header: str, entry_point: str) -> str:
    marker = f"def {entry_point}"
    if marker in prompt_header:
        return prompt_header[: prompt_header.index(marker)].rstrip()
    return "\n".join(
        line for line in prompt_header.splitlines()
        if line.startswith(("import ", "from "))
    )


def extract_python_solution(response_text: str, prompt_header: str, entry_point: str) -> str:
    prefix = _header_prefix_before_entry(prompt_header, entry_point)
    blocks = CODE_BLOCK_RE.findall(response_text)
    for b in blocks:
        if f"def {entry_point}" in b:
            return f"{prefix}\n\n{b}\n" if prefix else f"{b}\n"
    if blocks:
        code = blocks[0]
        if not code.lstrip().startswith(("def ", "import ", "from ", "class ")):
            indented = "\n".join(
                ("    " + ln if ln.strip() and not ln.startswith((" ", "\t")) else ln)
                for ln in code.splitlines()
            )
            return f"{prompt_header}\n{indented}\n"
        return f"{prompt_header}\n{code}\n"
    if f"def {entry_point}" in response_text:
        idx = response_text.index(f"def {entry_point}")
        return f"{prefix}\n\n{response_text[idx:]}\n" if prefix else f"{response_text[idx:]}\n"
    return f"{prompt_header}\n{response_text}\n"


def verify_humaneval(row: dict[str, Any], response_text: str) -> tuple[bool, str]:
    program = (
        extract_python_solution(response_text, row["prompt"], row["entry_point"])
        + "\n\n"
        + row["test"]
        + f"\n\ncheck({row['entry_point']})\n"
    )
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as tf:
        tf.write(program)
        script_path = tf.name
    try:
        proc = subprocess.run(
            [sys.executable, "-I", script_path],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if proc.returncode == 0:
            return True, "all-unit-tests-passed"
        err = (proc.stderr or proc.stdout or "").strip().splitlines()
        return False, (err[-1][:180] if err else f"exit-{proc.returncode}")
    except subprocess.TimeoutExpired:
        return False, "timeout-10s"
    finally:
        Path(script_path).unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# 1B. Google MBPP-Sanitized (Human-Verified Python Functions)
# ---------------------------------------------------------------------------
MBPP_CALL_RE = re.compile(r"assert\s+(?:not\s+)?\(*([A-Za-z_][A-Za-z0-9_]*)\s*\(")


def extract_mbpp_signature(row: dict[str, Any]) -> tuple[str, str]:
    entry = ""
    for tst in row.get("test_list") or []:
        m = MBPP_CALL_RE.search(str(tst))
        if m:
            entry = m.group(1)
            break
    code = str(row.get("code") or "")
    if entry:
        sig_m = re.search(rf"^(def\s+{re.escape(entry)}\s*\([^\n]*\)\s*:)", code, flags=re.MULTILINE)
        if sig_m:
            return entry, sig_m.group(1)
    first_def = re.search(r"^(def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^\n]*\)\s*:)", code, flags=re.MULTILINE)
    if first_def:
        return first_def.group(2), first_def.group(1)
    return entry or "solution", f"def {entry or 'solution'}(*args):"


def verify_mbpp(row: dict[str, Any], response_text: str) -> tuple[bool, str]:
    blocks = CODE_BLOCK_RE.findall(response_text)
    body = blocks[0] if blocks else response_text
    imports = "\n".join(row.get("test_imports") or [])
    tests = "\n".join(row.get("test_list") or [])
    program = f"{imports}\n\n{body}\n\n{tests}\n"
    with tempfile.NamedTemporaryFile("w", suffix=".py", delete=False, encoding="utf-8") as tf:
        tf.write(program)
        script_path = tf.name
    try:
        proc = subprocess.run(
            [sys.executable, "-I", script_path],
            capture_output=True,
            text=True,
            timeout=10,
        )
        if proc.returncode == 0:
            return True, "all-mbpp-assertions-passed"
        err = (proc.stderr or proc.stdout or "").strip().splitlines()
        return False, (err[-1][:180] if err else f"exit-{proc.returncode}")
    except subprocess.TimeoutExpired:
        return False, "timeout-10s"
    finally:
        Path(script_path).unlink(missing_ok=True)


# ---------------------------------------------------------------------------
# 2. GSM8K
# ---------------------------------------------------------------------------
NUM_RE = re.compile(r"[-+]?\d[\d,]*(?:\.\d+)?")


def normalize_number(s: str) -> str | None:
    cleaned = s.replace(",", "").strip()
    try:
        val = float(cleaned)
        if abs(val - round(val)) < 1e-9:
            return str(int(round(val)))
        return f"{val:.6g}"
    except ValueError:
        return None


def verify_gsm8k(row: dict[str, Any], response_text: str) -> tuple[bool, str]:
    gold_raw = row["answer"].split("####")[-1].strip()
    gold = normalize_number(gold_raw)
    # Prefer explicit Final Answer / #### / \boxed{}
    patterns = [
        r"(?:Final Answer|Answer)\s*[:=]\s*\$?\s*([-+]?\d[\d,]*(?:\.\d+)?)",
        r"####\s*\$?\s*([-+]?\d[\d,]*(?:\.\d+)?)",
        r"\\boxed\{\s*([-+]?\d[\d,]*(?:\.\d+)?)\s*\}",
    ]
    pred = None
    for pat in patterns:
        matches = re.findall(pat, response_text, flags=re.IGNORECASE)
        if matches:
            pred = normalize_number(matches[-1])
            break
    if pred is None:
        nums = NUM_RE.findall(response_text)
        if nums:
            pred = normalize_number(nums[-1])
    passed = (pred is not None) and (pred == gold)
    return passed, f"pred={pred} gold={gold}"


# ---------------------------------------------------------------------------
# 3. MMLU-Pro (10-option A..J)
# ---------------------------------------------------------------------------
def verify_mmlu_pro(row: dict[str, Any], response_text: str) -> tuple[bool, str]:
    gold = str(row["answer"]).strip().upper()
    patterns = [
        r"(?:Final Answer|The answer is|Answer)\s*[:=]?\s*\(?([A-J])\)?(?:\b|$)",
        r"\\boxed\{\s*\(?([A-J])\)?\s*\}",
        r"\*\*([A-J])\*\*\s*$",
    ]
    pred = None
    for pat in patterns:
        matches = re.findall(pat, response_text, flags=re.IGNORECASE)
        if matches:
            pred = matches[-1].upper()
            break
    if pred is None:
        tail_matches = re.findall(r"\b([A-J])\b", response_text[-120:])
        if tail_matches:
            pred = tail_matches[-1].upper()
    return pred == gold, f"pred={pred} gold={gold}"


# ---------------------------------------------------------------------------
# 4. Google IFEval (Deterministic Constraint Verifiers)
# ---------------------------------------------------------------------------
SUPPORTED_IFEVAL_CONSTRAINTS = {
    "punctuation:no_comma",
    "change_case:english_lowercase",
    "change_case:english_capital",
    "detectable_format:json_format",
    "detectable_format:title",
    "detectable_format:number_highlighted_sections",
    "keywords:existence",
    "keywords:forbidden_words",
    "keywords:frequency",
    "length_constraints:number_words",
    "length_constraints:number_paragraphs",
    "startend:end_checker",
    "startend:quotation",
}


def _cmp_relation(actual: int, relation: str | None, target: int) -> bool:
    rel = (relation or "at least").strip().lower()
    if rel in ("at least", ">="):
        return actual >= target
    if rel in ("less than", "<"):
        return actual < target
    if rel in ("at most", "<="):
        return actual <= target
    if rel in ("more than", ">"):
        return actual > target
    return actual == target


def check_ifeval_constraint(cid: str, kwargs: dict[str, Any], text: str) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    if cid == "punctuation:no_comma":
        return "," not in text
    if cid == "change_case:english_lowercase":
        letters = [c for c in text if c.isalpha() and c.isascii()]
        return bool(letters) and all(c.islower() for c in letters)
    if cid == "change_case:english_capital":
        letters = [c for c in text if c.isalpha() and c.isascii()]
        return bool(letters) and all(c.isupper() for c in letters)
    if cid == "detectable_format:json_format":
        candidate = stripped
        m = re.search(r"```(?:json)?\s*(.*?)\s*```", stripped, flags=re.DOTALL | re.IGNORECASE)
        if m:
            candidate = m.group(1).strip()
        try:
            json.loads(candidate)
            return True
        except Exception:
            return False
    if cid == "detectable_format:title":
        return bool(re.search(r"<<[^<>]+>>", text))
    if cid == "detectable_format:number_highlighted_sections":
        n = int(kwargs.get("num_highlights") or 1)
        highlights = re.findall(r"\*[^*\n]+\*", text)
        return len(highlights) >= n
    if cid == "keywords:existence":
        kws = kwargs.get("keywords") or []
        low = text.lower()
        return all(str(k).lower() in low for k in kws)
    if cid == "keywords:forbidden_words":
        fws = kwargs.get("forbidden_words") or []
        low = text.lower()
        return all(re.search(rf"\b{re.escape(str(w).lower())}\b", low) is None for w in fws)
    if cid == "keywords:frequency":
        kw = str(kwargs.get("keyword") or "").lower()
        freq = int(kwargs.get("frequency") or 0)
        count = len(re.findall(rf"\b{re.escape(kw)}\b", text.lower()))
        return _cmp_relation(count, kwargs.get("relation"), freq)
    if cid == "length_constraints:number_words":
        words = re.findall(r"\b\w+\b", text)
        return _cmp_relation(len(words), kwargs.get("relation"), int(kwargs.get("num_words") or 0))
    if cid == "length_constraints:number_paragraphs":
        paras = [p for p in re.split(r"\s*\*\*\*\s*|\n\s*\n", stripped) if p.strip()]
        return len(paras) == int(kwargs.get("num_paragraphs") or 1)
    if cid == "startend:end_checker":
        phrase = str(kwargs.get("end_phrase") or "").strip()
        return stripped.lower().endswith(phrase.lower())
    if cid == "startend:quotation":
        return len(stripped) >= 2 and stripped[0] == '"' and stripped[-1] == '"'
    return False


def verify_ifeval(row: dict[str, Any], response_text: str) -> tuple[bool, str]:
    cids = row["instruction_id_list"]
    kw_list = row["kwargs"]
    outcomes = []
    for cid, kw in zip(cids, kw_list):
        clean_kw = {k: v for k, v in (kw or {}).items() if v is not None}
        ok = check_ifeval_constraint(cid, clean_kw, response_text)
        outcomes.append(f"{cid}={'ok' if ok else 'fail'}")
        if not ok:
            return False, ",".join(outcomes)
    return True, ",".join(outcomes)


# ---------------------------------------------------------------------------
# Dataset Loader & Deterministic Stratified Sampler
# ---------------------------------------------------------------------------
def load_benchmark_suites(seed: int, n_humaneval: int, n_gsm8k: int, n_mmlu: int, n_ifeval: int, n_mbpp: int = 0) -> dict[str, list[dict[str, Any]]]:
    from datasets import load_dataset

    rng = random.Random(seed)
    suites: dict[str, list[dict[str, Any]]] = {}

    if n_humaneval > 0:
        he_ds = list(load_dataset("openai/openai_humaneval", split="test"))
        rng_he = random.Random(seed + 101)
        sampled_he = rng_he.sample(he_ds, min(n_humaneval, len(he_ds)))
        suites["humaneval"] = sorted(sampled_he, key=lambda r: r["task_id"])

    if n_mbpp > 0:
        mbpp_ds = list(load_dataset("google-research-datasets/mbpp", "sanitized", split="test"))
        rng_mb = random.Random(seed + 151)
        sampled_mb = rng_mb.sample(mbpp_ds, min(n_mbpp, len(mbpp_ds)))
        suites["mbpp_sanitized"] = sorted(sampled_mb, key=lambda r: int(r["task_id"]))

    if n_gsm8k > 0:
        gsm_ds = list(load_dataset("openai/gsm8k", "main", split="test"))
        rng_gsm = random.Random(seed + 202)
        suites["gsm8k"] = rng_gsm.sample(gsm_ds, min(n_gsm8k, len(gsm_ds)))

    if n_mmlu > 0:
        mmlu_ds = list(load_dataset("TIGER-Lab/MMLU-Pro", split="test"))
        by_cat: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for row in mmlu_ds:
            if len(row.get("options") or []) >= 4:
                by_cat[str(row.get("category") or "other")].append(row)
        cats = sorted(by_cat.keys())
        per_cat = max(1, n_mmlu // max(1, len(cats)))
        rng_mmlu = random.Random(seed + 303)
        picked: list[dict[str, Any]] = []
        for cat in cats:
            pool = by_cat[cat]
            picked.extend(rng_mmlu.sample(pool, min(per_cat, len(pool))))
        if len(picked) < n_mmlu:
            used_ids = {r["question_id"] for r in picked}
            rem = [r for r in mmlu_ds if r["question_id"] not in used_ids]
            picked.extend(rng_mmlu.sample(rem, min(n_mmlu - len(picked), len(rem))))
        suites["mmlu_pro"] = picked[:n_mmlu]

    if n_ifeval > 0:
        if_ds = list(load_dataset("google/IFEval", split="train"))
        eligible = [
            row for row in if_ds
            if row.get("instruction_id_list")
            and all(cid in SUPPORTED_IFEVAL_CONSTRAINTS for cid in row["instruction_id_list"])
        ]
        rng_if = random.Random(seed + 404)
        suites["ifeval"] = rng_if.sample(eligible, min(n_ifeval, len(eligible)))

    return suites


def build_prompt(suite_name: str, row: dict[str, Any]) -> tuple[str, int, str]:
    if suite_name == "humaneval":
        prompt = (
            "Complete the following Python 3 function so that it satisfies the docstring and passes all edge cases. "
            "Return ONLY a valid ```python ... ``` code block containing the complete function definition (including necessary imports).\n\n"
            f"```python\n{row['prompt']}\n```"
        )
        return prompt, 2048, str(row["task_id"])
    if suite_name == "mbpp_sanitized":
        _, sig_line = extract_mbpp_signature(row)
        imports_hint = "\n".join(row.get("test_imports") or [])
        starter = f"{imports_hint}\n{sig_line}".strip()
        prompt = (
            "Implement the following Python 3 function cleanly so that it handles all standard and boundary cases.\n"
            "Return ONLY a valid ```python ... ``` code block containing the complete function implementation.\n\n"
            f"Specification: {row['prompt']}\n"
            f"Required signature:\n```python\n{starter}\n```"
        )
        return prompt, 2048, f"MBPP/{row['task_id']}"
    if suite_name == "gsm8k":
        prompt = (
            "Solve the following math problem step by step. Keep your reasoning concise, and end your response with "
            "`Final Answer: <number>` (just the numeric value, no units).\n\n"
            f"Problem: {row['question']}"
        )
        return prompt, 768, f"gsm8k-{hashlib.sha256(row['question'].encode()).hexdigest()[:10]}"
    if suite_name == "mmlu_pro":
        letters = "ABCDEFGHIJ"
        opts = "\n".join(
            f"({letters[i]}) {opt}" for i, opt in enumerate((row["options"] or [])[:10])
        )
        prompt = (
            f"Category: {row.get('category', 'general')}\n"
            "Analyze the multiple-choice question concisely and conclude with `Final Answer: X` where X is the single option letter (A-J).\n\n"
            f"Question:\n{row['question']}\n\nOptions:\n{opts}"
        )
        return prompt, 768, f"mmlu-pro-{row['question_id']}"
    if suite_name == "ifeval":
        return str(row["prompt"]), 1536, f"ifeval-{row['key']}"
    raise ValueError(f"Unknown suite {suite_name}")


def verify_item(suite_name: str, row: dict[str, Any], text: str) -> tuple[bool, str]:
    if suite_name == "humaneval":
        return verify_humaneval(row, text)
    if suite_name == "mbpp_sanitized":
        return verify_mbpp(row, text)
    if suite_name == "gsm8k":
        return verify_gsm8k(row, text)
    if suite_name == "mmlu_pro":
        return verify_mmlu_pro(row, text)
    if suite_name == "ifeval":
        return verify_ifeval(row, text)
    raise ValueError(f"Unknown suite {suite_name}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--endpoint", default="http://127.0.0.1:8000/v1")
    ap.add_argument("--base-model", default="qwen4-35b-a3b-base")
    ap.add_argument("--candidate-model", default="qwen4-35b-a3b-stage1-2-r32")
    ap.add_argument("--seed", type=int, default=20261210)
    ap.add_argument("--n-humaneval", type=int, default=35)
    ap.add_argument("--n-mbpp", type=int, default=0)
    ap.add_argument("--n-gsm8k", type=int, default=35)
    ap.add_argument("--n-mmlu", type=int, default=42)
    ap.add_argument("--n-ifeval", type=int, default=30)
    ap.add_argument("--output", required=True)
    ap.add_argument("--dry-run-load", action="store_true")
    args = ap.parse_args()

    suites = load_benchmark_suites(
        seed=args.seed,
        n_humaneval=args.n_humaneval,
        n_gsm8k=args.n_gsm8k,
        n_mmlu=args.n_mmlu,
        n_ifeval=args.n_ifeval,
        n_mbpp=args.n_mbpp,
    )
    counts = {k: len(v) for k, v in suites.items()}
    print(f"[general-benchmarks] Loaded official HF suites: {counts}", flush=True)
    if args.dry_run_load:
        Path(args.output).write_text(json.dumps({"status": "dry-run-ok", "counts": counts}, indent=2) + "\n")
        return 0

    suite_reports: dict[str, Any] = {}
    total_base_pass = 0
    total_cand_pass = 0
    total_items = 0
    total_wins = 0
    total_losses = 0
    total_ties = 0

    for suite_name, rows in suites.items():
        print(f"\n=== Grading Suite: {suite_name} ({len(rows)} items) ===", flush=True)
        base_passes = 0
        cand_passes = 0
        wins = 0
        losses = 0
        ties = 0
        items_out = []

        for idx, row in enumerate(rows):
            prompt, max_toks, item_id = build_prompt(suite_name, row)
            # Balanced arm ordering so neither model benefits from cache/ordering bias
            order = (
                [args.base_model, args.candidate_model]
                if idx % 2 == 0
                else [args.candidate_model, args.base_model]
            )
            res_map: dict[str, dict[str, Any]] = {}
            for mid in order:
                gen = chat_completion(args.endpoint, mid, prompt, max_tokens=max_toks)
                ok, detail = verify_item(suite_name, row, gen["text"])
                res_map[mid] = {
                    "passed": ok,
                    "detail": detail,
                    "wallSeconds": gen["wallSeconds"],
                    "completionTokens": gen["completionTokens"],
                }

            b_ok = res_map[args.base_model]["passed"]
            c_ok = res_map[args.candidate_model]["passed"]
            base_passes += int(b_ok)
            cand_passes += int(c_ok)
            if c_ok and not b_ok:
                wins += 1
            elif b_ok and not c_ok:
                losses += 1
            else:
                ties += 1

            print(
                f"[{suite_name} {idx + 1}/{len(rows)}] {item_id} | "
                f"base={'PASS' if b_ok else 'FAIL'} ({res_map[args.base_model]['detail']}) | "
                f"cand={'PASS' if c_ok else 'FAIL'} ({res_map[args.candidate_model]['detail']})",
                flush=True,
            )
            items_out.append({
                "id": item_id,
                "base": res_map[args.base_model],
                "candidate": res_map[args.candidate_model],
            })

        n = len(rows)
        total_items += n
        total_base_pass += base_passes
        total_cand_pass += cand_passes
        total_wins += wins
        total_losses += losses
        total_ties += ties

        suite_reports[suite_name] = {
            "items": n,
            "basePassed": base_passes,
            "basePassRate": round(base_passes / max(1, n), 4),
            "candidatePassed": cand_passes,
            "candidatePassRate": round(cand_passes / max(1, n), 4),
            "passRateDelta": round((cand_passes - base_passes) / max(1, n), 4),
            "pairedWins": wins,
            "pairedLosses": losses,
            "ties": ties,
            "records": items_out,
        }
        # Checkpoint partial report after each suite so progress is never lost
        _write_report(args, suite_reports, total_items, total_base_pass, total_cand_pass, total_wins, total_losses, total_ties)

    print("\n=== GENERAL INTELLIGENCE & CODING SUITE COMPLETE ===", flush=True)
    return 0


def _write_report(args, suite_reports, total_items, total_base_pass, total_cand_pass, total_wins, total_losses, total_ties):
    payload = {
        "schema": "amos.general-capability-non-regression-report",
        "version": 1,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "seed": args.seed,
        "baseModel": args.base_model,
        "candidateModel": args.candidate_model,
        "aggregate": {
            "totalItems": total_items,
            "basePassed": total_base_pass,
            "basePassRate": round(total_base_pass / max(1, total_items), 4),
            "candidatePassed": total_cand_pass,
            "candidatePassRate": round(total_cand_pass / max(1, total_items), 4),
            "passRateDelta": round((total_cand_pass - total_base_pass) / max(1, total_items), 4),
            "pairedWins": total_wins,
            "pairedLosses": total_losses,
            "ties": total_ties,
            "nonRegressing": (total_cand_pass - total_base_pass) / max(1, total_items) >= -0.02,
        },
        "suites": suite_reports,
    }
    raw = json.dumps(payload, sort_keys=True).encode("utf-8")
    payload["digest"] = hashlib.sha256(raw).hexdigest()
    Path(args.output).write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    raise SystemExit(main())
