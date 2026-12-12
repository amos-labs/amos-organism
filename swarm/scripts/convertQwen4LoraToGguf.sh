#!/usr/bin/env bash
# Convert a trained Qwen4-35B-A3B PEFT LoRA adapter (adapter_model.safetensors)
# into a llama.cpp-compatible BF16 GGUF LoRA (.gguf) on the CPU research runner
# (no GPU required) and upload the verified GGUF + SHA-256 receipt to S3.
set -euo pipefail

export AWS_PROFILE="${AWS_PROFILE:-amos-benchmark}"
RUNNER_INSTANCE_ID="${AMOS_RUNNER_INSTANCE_ID:-i-08ed5227ea48bad2a}"
REGION="${AWS_REGION:-us-east-1}"
ADAPTER_S3_URI="${1:?Usage: convertQwen4LoraToGguf.sh <s3://.../adapter> <s3://.../adapter.gguf>}"
OUT_GGUF_S3_URI="${2:?Usage: convertQwen4LoraToGguf.sh <s3://.../adapter> <s3://.../adapter.gguf>}"
TRAINER_IMAGE="${AMOS_CONVERTER_IMAGE:-amos-qwen4-trainer:v4}"

FUSE_B64="$(base64 -w0 "$(dirname "${BASH_SOURCE[0]}")/fuseQwen4LoraGguf.py")"

PARAMS_JSON="$(python3 -c '
import json, sys
adapter_s3, out_s3, image, fuse_b64 = sys.argv[1:5]
cmds = [
    "set -eu",
    "WORK=/tmp/gguf-lora-convert",
    "rm -rf \"$WORK\" && mkdir -p \"$WORK/base\" \"$WORK/adapter\" \"$WORK/out\"",
    f"printf \"%s\" \"{fuse_b64}\" | base64 -d > \"$WORK/fuseQwen4LoraGguf.py\"",
    f"aws s3 sync \"{adapter_s3}/\" \"$WORK/adapter/\" --region us-east-1 --only-show-errors",
    "curl -fsSL https://huggingface.co/Qwen/Qwen4-35B-A3B/resolve/main/config.json -o \"$WORK/base/config.json\"",
    "cp \"$WORK/adapter\"/tokenizer* \"$WORK/adapter/chat_template.jinja\" \"$WORK/base/\" 2>/dev/null || true",
    "if [ ! -f /tmp/llama.cpp/convert_lora_to_gguf.py ]; then mkdir -p /tmp/llama.cpp && curl -fsSL https://github.com/ggml-org/llama.cpp/archive/refs/heads/master.tar.gz | tar -xz -C /tmp/llama.cpp --strip-components=1; fi",
    "chown -R 10001:10001 \"$WORK/out\" \"$WORK/fuseQwen4LoraGguf.py\"",
    f"docker run --rm --entrypoint /bin/bash -v \"$WORK:/work/convert:rw\" -v /tmp/llama.cpp:/work/llama.cpp:ro \"{image}\" -c \"PYTHONPATH=/work/llama.cpp/gguf-py:/work/llama.cpp /opt/venv/bin/python /work/llama.cpp/convert_lora_to_gguf.py --base /work/convert/base --outfile /work/convert/out/adapter.raw.gguf --outtype bf16 /work/convert/adapter && PYTHONPATH=/work/llama.cpp/gguf-py:/work/llama.cpp /opt/venv/bin/python /work/convert/fuseQwen4LoraGguf.py /work/convert/out/adapter.raw.gguf /work/convert/out/adapter.gguf && rm -f /work/convert/out/adapter.raw.gguf\" 2>&1 | tail -n 20",
    "sha256sum \"$WORK/out/adapter.gguf\" > \"$WORK/out/adapter.gguf.sha256\"",
    "ls -lh \"$WORK/out/adapter.gguf\" && cat \"$WORK/out/adapter.gguf.sha256\"",
    f"aws s3 cp \"$WORK/out/adapter.gguf\" \"{out_s3}\" --region us-east-1 --only-show-errors",
    f"aws s3 cp \"$WORK/out/adapter.gguf.sha256\" \"{out_s3}.sha256\" --region us-east-1 --only-show-errors",
    "echo GGUF_LORA_EXPORT_COMPLETE"
]
print(json.dumps({"commands": cmds}))
' "$ADAPTER_S3_URI" "$OUT_GGUF_S3_URI" "$TRAINER_IMAGE" "$FUSE_B64")"

CMD_ID="$(aws ssm send-command \
  --region "$REGION" \
  --instance-ids "$RUNNER_INSTANCE_ID" \
  --document-name AWS-RunShellScript \
  --timeout-seconds 300 \
  --parameters "$PARAMS_JSON" \
  --query 'Command.CommandId' --output text)"

for _ in $(seq 1 60); do
  ST="$(aws ssm get-command-invocation --region "$REGION" --command-id "$CMD_ID" --instance-id "$RUNNER_INSTANCE_ID" --query 'Status' --output text 2>/dev/null || echo Pending)"
  if [[ "$ST" == "Success" || "$ST" == "Failed" || "$ST" == "TimedOut" || "$ST" == "Cancelled" ]]; then
    aws ssm get-command-invocation --region "$REGION" --command-id "$CMD_ID" --instance-id "$RUNNER_INSTANCE_ID" --query 'StandardOutputContent' --output text
    [[ "$ST" == "Success" ]] && exit 0
    aws ssm get-command-invocation --region "$REGION" --command-id "$CMD_ID" --instance-id "$RUNNER_INSTANCE_ID" --query 'StandardErrorContent' --output text >&2
    exit 1
  fi
  sleep 4
done
echo "Timed out waiting for GGUF LoRA conversion command $CMD_ID" >&2
exit 1
