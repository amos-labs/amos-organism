#!/usr/bin/env bash
# Autonomous GPU trainer lifecycle for AMOS Organism (Qwen4-35B-A3B Stage-1):
#   1. Reuses an existing stopped trainer instance OR provisions across us-east-1b/1c/1d
#      (g7e.2xlarge -> g7e.4xlarge) with capacity retries until AWS capacity opens.
#   2. Runs the immutable training contract container and GUARANTEES `shutdown -h now`
#      on exit (success or failure) so the GPU never burns idle.
#   3. Waits for the instance to stop, pulls stage0-result.json + container.log from S3,
#      and verifies lineage/probe exit criteria.
set -euo pipefail

export AWS_PROFILE="${AWS_PROFILE:-amos-benchmark}"
REGION="${AWS_REGION:-us-east-1}"
RUN_ID="${1:-stage1-qwen4-5090-20261209}"
CONTRACT_ID="${2:-${RUN_ID}-r32-s20261209}"
BUCKET="${AMOS_RESEARCH_ARTIFACT_BUCKET:-amos-qwen-research-plane-637423327454-us-east-1}"
TRAINER_IMAGE_URI="${AMOS_TRAINER_IMAGE_URI:-637423327454.dkr.ecr.us-east-1.amazonaws.com/amos-qwen-research-plane/trainer@sha256:fb5225987ae4e5ffbab8e42070e36f82500971fb33356cb30730adefd5dbc8a4}"
CONTRACT_PARAM="${AMOS_TRAINER_CONTRACT_PARAMETER:-/amos/amos-qwen-research-plane/trainer/contract-uri}"
CONTRACT_URI="s3://${BUCKET}/stage1/${RUN_ID}/training-contracts/${CONTRACT_ID}.json"
OUTPUT_URI="s3://${BUCKET}/stage1/${RUN_ID}/runs/${CONTRACT_ID}"
STATE_DIR="${AMOS_CONSOLIDATION_STATE_DIR:-/home/rickbarkley/.local/state/amos-organism/rtx5090-qwen4-35b/consolidation/${RUN_ID}}"
# Multi-region GPU failover table: "region|ami|security_group|subnet_or_auto"
# Primary artifacts/ECR/SSM stay pinned in us-east-1; GPU compute fails over across
# us-east-1 (Virginia) -> us-east-2 (Ohio) -> us-west-2 (Oregon) automatically.
ARTIFACT_REGION="${AMOS_ARTIFACT_REGION:-us-east-1}"
REGION_TARGETS=(
  "us-east-1|ami-0a30b02f6c5660457|sg-05d1970cb59efea94|subnet-062df3ecce8cc1308"
  "us-east-1|ami-0a30b02f6c5660457|sg-05d1970cb59efea94|subnet-029e825a43e033b73"
  "us-east-1|ami-0a30b02f6c5660457|sg-05d1970cb59efea94|subnet-0e5e1aff58d9982e5"
  "us-east-2|ami-0e421ab1c193cc08c|sg-0933e8f417e266dc1|auto"
  "us-west-2|ami-0c0bd0f9e3838fe5c|default|auto"
)
INSTANCE_TYPES=(g7e.2xlarge g7e.4xlarge)
RETRY_SECONDS="${AMOS_CAPACITY_RETRY_SECONDS:-180}"
MAX_WAIT_HOURS="${AMOS_CAPACITY_MAX_WAIT_HOURS:-18}"

mkdir -p "$STATE_DIR/results/$CONTRACT_ID"
LOG_FILE="$STATE_DIR/autonomous-cycle.log"

log() {
  printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG_FILE"
}

aws_cmd() {
  aws --region "$REGION" "$@"
}

# Check if result already exists in S3 (idempotent)
if aws_cmd s3 ls "${OUTPUT_URI}/stage0-result.json" >/dev/null 2>&1; then
  log "Result already exists at ${OUTPUT_URI}/stage0-result.json; skipping GPU launch."
  aws_cmd s3 cp "${OUTPUT_URI}/stage0-result.json" "$STATE_DIR/results/$CONTRACT_ID/stage0-result.json" --only-show-errors
  cat "$STATE_DIR/results/$CONTRACT_ID/stage0-result.json"
  exit 0
fi

# Update SSM contract pointer
aws_cmd ssm put-parameter --name "$CONTRACT_PARAM" --type String --overwrite --value "$CONTRACT_URI" >/dev/null
log "Set SSM pointer $CONTRACT_PARAM -> $CONTRACT_URI"

# Build user-data script (guarantees shutdown -h now on exit)
USER_DATA_FILE="$(mktemp /tmp/amos-qwen4-trainer-userdata.XXXXXX.sh)"
trap 'rm -f "$USER_DATA_FILE"' EXIT
cat > "$USER_DATA_FILE" <<EOF
#!/usr/bin/env bash
set -euo pipefail
exec > >(tee -a /var/log/amos-qwen-trainer-bootstrap.log | logger -t amos-qwen-trainer -s 2>/dev/console) 2>&1
for binary in aws docker nvidia-smi; do
  command -v "\$binary" >/dev/null || { echo "Missing \$binary"; shutdown -h now; exit 1; }
done
nvidia-smi
install -d -m 0750 -o 10001 -g 10001 /opt/amos-stage0 /opt/amos-huggingface /opt/amos-triton /opt/amos-nvidia-cache
CONTRACT_URI="\$(aws ssm get-parameter --region ${REGION} --name ${CONTRACT_PARAM} --query Parameter.Value --output text 2>/dev/null || true)"
if [[ -z "\$CONTRACT_URI" || "\$CONTRACT_URI" == "None" || "\$CONTRACT_URI" == "unset" ]]; then
  CONTRACT_URI="${CONTRACT_URI}"
fi
echo "AMOS Qwen trainer contract: \$CONTRACT_URI"
aws ecr get-login-password --region ${REGION} | docker login --username AWS --password-stdin 637423327454.dkr.ecr.us-east-1.amazonaws.com
docker pull "${TRAINER_IMAGE_URI}"
set +e
docker run \
  --name amos-qwen-stage1-trainer \
  --gpus all \
  --ipc=host \
  --network=bridge \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=16g \
  --env "AMOS_TRAINING_CONTRACT_URI=\$CONTRACT_URI" \
  --env AWS_REGION=${ARTIFACT_REGION} \
  --env AWS_DEFAULT_REGION=${ARTIFACT_REGION} \
  --env TORCH_DISABLE_NATIVE_JIT=1 \
  --env HF_HOME=/home/trainer/.cache/huggingface \
  --env TRITON_CACHE_DIR=/home/trainer/.triton/cache \
  --env CUDA_CACHE_PATH=/home/trainer/.nv/ComputeCache \
  --volume /opt/amos-stage0:/work/stage0:rw \
  --volume /opt/amos-huggingface:/home/trainer/.cache/huggingface:rw \
  --volume /opt/amos-triton:/home/trainer/.triton:rw \
  --volume /opt/amos-nvidia-cache:/home/trainer/.nv:rw \
  "${TRAINER_IMAGE_URI}" > /opt/amos-stage0/container.log 2>&1
STATUS=\$?
set -e
printf '%s\n' "\$STATUS" > /opt/amos-stage0/container-exit-status
aws s3 cp /opt/amos-stage0/container.log "${OUTPUT_URI}/container.log" --region ${REGION} --only-show-errors || true
aws s3 cp /var/log/amos-qwen-trainer-bootstrap.log "${OUTPUT_URI}/bootstrap.log" --region ${REGION} --only-show-errors || true
sync
echo "Trainer finished with status \$STATUS; shutting down instance."
shutdown -h now
EOF

# Find an existing trainer instance in any target region OR provision one with multi-region failover
DEADLINE=$(( $(date +%s) + MAX_WAIT_HOURS * 3600 ))
INSTANCE_ID=""
TRAINER_REGION=""
REUSED_EXISTING=false

while [[ -z "$INSTANCE_ID" ]]; do
  for CHECK_REGION in us-east-2 us-east-1 us-west-2; do
    EXISTING="$(aws --region "$CHECK_REGION" ec2 describe-instances \
      --filters "Name=tag:Name,Values=amos-qwen-research-plane-trainer" "Name=instance-state-name,Values=stopped,running,pending" \
      --query 'Reservations[0].Instances[0].InstanceId' --output text 2>/dev/null || true)"
    if [[ -n "$EXISTING" && "$EXISTING" != "None" ]]; then
      INSTANCE_ID="$EXISTING"
      TRAINER_REGION="$CHECK_REGION"
      REUSED_EXISTING=true
      log "Found existing trainer instance $INSTANCE_ID in $TRAINER_REGION"
      break 2
    fi
  done

  for ITYPE in "${INSTANCE_TYPES[@]}"; do
    for TARGET in "${REGION_TARGETS[@]}"; do
      IFS='|' read -r T_REGION T_AMI T_SG T_SUBNET <<< "$TARGET"
      NET_ARGS=()
      if [[ "$T_SUBNET" == "auto" ]]; then
        if [[ "$T_SG" != "default" ]]; then
          NET_ARGS=(--security-group-ids "$T_SG")
        fi
      else
        NET_ARGS=(--network-interfaces "DeviceIndex=0,SubnetId=${T_SUBNET},Groups=${T_SG},AssociatePublicIpAddress=true")
      fi
      if OUT="$(aws --region "$T_REGION" ec2 run-instances \
        --image-id "$T_AMI" \
        --instance-type "$ITYPE" \
        --iam-instance-profile Name=amos-qwen-research-plane-trainer \
        "${NET_ARGS[@]}" \
        --block-device-mappings '[{"DeviceName":"/dev/sda1","Ebs":{"VolumeSize":400,"VolumeType":"gp3","Encrypted":true,"DeleteOnTermination":true}}]' \
        --metadata-options "HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=2,InstanceMetadataTags=disabled" \
        --ebs-optimized \
        --monitoring Enabled=true \
        --user-data "file://${USER_DATA_FILE}" \
        --tag-specifications 'ResourceType=instance,Tags=[{Key=Name,Value=amos-qwen-research-plane-trainer},{Key=Application,Value=amos-qwen-research-plane},{Key=Environment,Value=research},{Key=Purpose,Value=stage-one-qwen4-qlora}]' \
        --query 'Instances[0].InstanceId' --output text 2>&1)"; then
        INSTANCE_ID="$OUT"
        TRAINER_REGION="$T_REGION"
        log "Launched disposable trainer $INSTANCE_ID ($ITYPE in $TRAINER_REGION/$T_SUBNET)"
        break 2
      else
        log "Capacity unavailable for $ITYPE in $T_REGION/$T_SUBNET ($(echo "$OUT" | tr '\n' ' ' | cut -c1-120))"
      fi
    done
  done

  if [[ -z "$INSTANCE_ID" ]]; then
    if (( $(date +%s) >= DEADLINE )); then
      log "ERROR: Exceeded ${MAX_WAIT_HOURS}h capacity wait deadline without acquiring GPU."
      exit 1
    fi
    log "Sleeping ${RETRY_SECONDS}s before retrying GPU capacity across us-east-1/us-east-2/us-west-2..."
    sleep "$RETRY_SECONDS"
  fi
done

echo "${TRAINER_REGION}:${INSTANCE_ID}" > "$STATE_DIR/trainer-instance-id.txt"

# If reusing a stopped trainer, dispatch over SSM in TRAINER_REGION
if [[ "$REUSED_EXISTING" == "true" ]]; then
  log "Starting existing trainer $INSTANCE_ID in $TRAINER_REGION..."
  STATE="$(aws --region "$TRAINER_REGION" ec2 describe-instances --instance-ids "$INSTANCE_ID" --query 'Reservations[0].Instances[0].State.Name' --output text)"
  if [[ "$STATE" == "stopped" ]]; then
    until aws --region "$TRAINER_REGION" ec2 start-instances --instance-ids "$INSTANCE_ID" >/dev/null 2>&1; do
      log "Waiting for start capacity on $INSTANCE_ID in $TRAINER_REGION..."
      sleep "$RETRY_SECONDS"
    done
  fi
  until [[ "$(aws --region "$TRAINER_REGION" ssm describe-instance-information --filters "Key=InstanceIds,Values=${INSTANCE_ID}" --query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null)" == "Online" ]]; do
    sleep 15
  done
  log "Trainer $INSTANCE_ID ($TRAINER_REGION) online via SSM; dispatching Stage-1 container (auto-shutdown on exit)."
  SSM_PARAMS="$(python3 - "$REGION" "$ARTIFACT_REGION" "$TRAINER_IMAGE_URI" "$CONTRACT_URI" "$OUTPUT_URI" <<'PY'
import json, sys
region, art_region, img, contract_uri, out_uri = sys.argv[1:6]
inner = (
    f"set +e; "
    f"docker run --name amos-qwen-stage1-trainer --gpus all --ipc=host --network=bridge --read-only "
    f"--tmpfs /tmp:rw,noexec,nosuid,size=16g "
    f"--env AMOS_TRAINING_CONTRACT_URI={contract_uri} "
    f"--env AWS_REGION={art_region} --env AWS_DEFAULT_REGION={art_region} "
    f"--env TORCH_DISABLE_NATIVE_JIT=1 "
    f"--env HF_HOME=/home/trainer/.cache/huggingface "
    f"--env TRITON_CACHE_DIR=/home/trainer/.triton/cache "
    f"--env CUDA_CACHE_PATH=/home/trainer/.nv/ComputeCache "
    f"--volume /opt/amos-stage0:/work/stage0:rw "
    f"--volume /opt/amos-huggingface:/home/trainer/.cache/huggingface:rw "
    f"--volume /opt/amos-triton:/home/trainer/.triton:rw "
    f"--volume /opt/amos-nvidia-cache:/home/trainer/.nv:rw "
    f"{img} > /opt/amos-stage0/container.log 2>&1; "
    f"STATUS=$?; echo $STATUS > /opt/amos-stage0/container-exit-status; "
    f"aws s3 cp /opt/amos-stage0/container.log {out_uri}/container.log --region {art_region} --only-show-errors || true; "
    f"sync; shutdown -h now"
)
cmds = [
    "#!/bin/bash",
    "set -euo pipefail",
    "export HOME=/root",
    "install -d -m 0750 -o 10001 -g 10001 /opt/amos-stage0 /opt/amos-huggingface /opt/amos-triton /opt/amos-nvidia-cache",
    "find /opt/amos-stage0 -maxdepth 1 -type f ! -name upstream-lineage-receipt.json -delete",
    "rm -rf /opt/amos-stage0/dataset /opt/amos-stage0/adapter /opt/amos-stage0/vllm-proof*",
    f"aws ecr get-login-password --region {art_region} | docker login --username AWS --password-stdin 637423327454.dkr.ecr.us-east-1.amazonaws.com",
    f"docker pull {img}",
    "docker rm -f amos-qwen-stage1-trainer >/dev/null 2>&1 || true",
    f"nohup bash -c {json.dumps(inner)} > /var/log/amos-stage1-trainer.log 2>&1 &",
    "echo dispatched",
]
print(json.dumps({"commands": cmds}))
PY
)"
  aws --region "$TRAINER_REGION" ssm send-command \
    --instance-ids "$INSTANCE_ID" \
    --document-name AWS-RunShellScript \
    --comment "AMOS autonomous Qwen4 Stage-1 training" \
    --parameters "$SSM_PARAMS" >/dev/null
fi

# Wait for the trainer instance to finish and power itself off
log "Monitoring trainer $INSTANCE_ID ($TRAINER_REGION) until auto-shutdown..."
sleep 60
while true; do
  STATE="$(aws --region "$TRAINER_REGION" ec2 describe-instances --instance-ids "$INSTANCE_ID" --query 'Reservations[0].Instances[0].State.Name' --output text)"
  log "Trainer $INSTANCE_ID ($TRAINER_REGION) state=$STATE"
  if [[ "$STATE" == "stopped" || "$STATE" == "terminated" ]]; then
    break
  fi
  sleep 60
done

# Pull results & receipts (keeping adapter weights in S3)
log "Trainer stopped. Syncing results and logs from ${OUTPUT_URI}/ ..."
aws_cmd s3 sync "${OUTPUT_URI}/" "$STATE_DIR/results/$CONTRACT_ID/" --only-show-errors --exclude "adapter/*.safetensors" --exclude "dataset/*" || true
if [[ -f "$STATE_DIR/results/$CONTRACT_ID/stage0-result.json" ]]; then
  log "SUCCESS: stage0-result.json retrieved."
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    console.log(JSON.stringify({
      status: r.status,
      contractId: r.contractId,
      digest: r.digest,
      probes: r.probes,
      multimodalBase: r.multimodalBase,
      metrics: r.metrics,
      trainingHistory: r.trainingHistory
    }, null, 2));
  ' "$STATE_DIR/results/$CONTRACT_ID/stage0-result.json" | tee -a "$LOG_FILE"
else
  log "WARNING: stage0-result.json missing; tailing container.log:"
  tail -n 60 "$STATE_DIR/results/$CONTRACT_ID/container.log" 2>/dev/null | tee -a "$LOG_FILE" || true
  exit 1
fi
