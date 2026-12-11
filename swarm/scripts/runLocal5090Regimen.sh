#!/usr/bin/env bash
set -euo pipefail
O="${AMOS_ORGANISM_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
S="${AMOS_ORGANISM_STATE_DIR:-$HOME/.local/state/amos-organism/rtx5090-qwen4-35b}"
mkdir -p "$S/store" "$S/procedures" "$S/sleep-reports"

K="$(tr -d '[:space:]' < "$HOME/.config/amos-local-ai/api-key" 2>/dev/null || secret-tool lookup application coding-harness environment AMOS_LOCAL_AI_API_KEY)"
export AMOS_LOCAL_AI_API_KEY="$K" AMOS_LOCAL_BENCHMARK_API_KEY="$K" AMOS_BENCH_API_KEY="$K"
export AMOS_QWEN_RESEARCH_URL="${AMOS_QWEN_RESEARCH_URL:-https://amos.tailcd7057.ts.net/v1}"
export AMOS_QWEN_SERVED_MODEL="${AMOS_QWEN_SERVED_MODEL:-qwen4-35b-a3b-q6-128k}"
SLOTS_URL="${AMOS_QWEN_SLOTS_URL:-https://amos.tailcd7057.ts.net/slots?model=${AMOS_QWEN_SERVED_MODEL}}"

D="$(date +%Y-%m-%d)"
P="$S/procedures/skill-transfer-${D}.jsonl"
W="$(printf '%s-rtx5090' "$AMOS_QWEN_SERVED_MODEL" | sha256sum | awk '{print $1}')"
if [[ ! -f "$P" ]]; then
  echo "[regimen] sequential procedure learning ($D) on ${AMOS_QWEN_SERVED_MODEL}..."
  node "$O/swarm/evals/conversation_workflows/skill-transfer.mjs" \
    --base-url "$AMOS_QWEN_RESEARCH_URL" --model "$AMOS_QWEN_SERVED_MODEL" \
    --weights-sha256 "$W" --seed "rtx5090-${D}" --max-output-tokens 8192 --output "$P"
fi

EXTRA_FLAGS=()
if [[ "${AMOS_ENABLE_TURNKEY_CLOUD_CONSOLIDATION:-1}" == "1" ]]; then
  EXTRA_FLAGS+=(--turnkey-consolidation)
  if [[ "${AMOS_DEPLOY_PROD_ON_PROMOTE:-0}" == "1" ]]; then
    EXTRA_FLAGS+=(--deploy-prod-on-promote)
  fi
fi

echo "[regimen] starting Standing Orders v2 idle-aware RTX 5090 sleep, coding/math & real-intake loop..."
exec node "$O/swarm/scripts/runSleepCycle.js" \
  --standing-orders "$O/swarm/benchmarks/amos-local-5090-standing-orders-v2.json" \
  --output-queue "$S/sleep-queue.json" --ledger "$S/sleep-ledger.jsonl" \
  --reports-dir "$S/sleep-reports" --store "$S/store" \
  --watermark "$S/consolidation-watermark.json" \
  --enable-grading --grading-model-ids "$AMOS_QWEN_SERVED_MODEL" --grading-effort "low" \
  --quiet-seconds 30 --poll-seconds 10 \
  --slots-url "$SLOTS_URL" \
  --amosd-state-dir "$HOME/.local/state/coding-harness" \
  "${EXTRA_FLAGS[@]}" \
  --daemon
