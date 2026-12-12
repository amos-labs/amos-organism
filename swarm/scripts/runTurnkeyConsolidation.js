#!/usr/bin/env node
/**
 * Turnkey Autonomous Cloud Consolidation Runner (`--consolidation-cmd` target).
 *
 * Triggered automatically by `runSleepCycle.js` when `novelty-gated-consolidation`
 * crosses `>= 150` novel real or on-policy self-repair episodes (or invoked manually
 * with `--dry-run` / `--evaluate-only`).
 *
 * End-to-end unattended pipeline:
 *   1. Qualifies a zero-leakage Union-Find SFT + 1.00x-length Anchored-DPO dataset
 *      from the live SwarmLearningStore + consented CLI/KMS traces.
 *   2. Mints the Pareto Anti-Forgetting training contract (`rank=16, sftLr=3.5e-5,
 *      dpoBeta=0.30, dpoLr=5e-6, anchorWeight=0.50`) and uploads artifacts to S3.
 *   3. Starts the disposable Blackwell GPU (`i-06cb01548c94b66cb` in `us-east-2`),
 *      dispatches the fail-closed E2E script (`trap cleanup EXIT -> shutdown -h now`),
 *      and waits for the GPU to return to `stopped` (with a hard wall-clock safety
 *      stop so the GPU can NEVER burn idle).
 *   4. Syncs S3 results and evaluates `evaluateSovereignConsolidationGates()` across
 *      both 96 blind-seed AMOS governance holdouts and 124-item mainstream coding &
 *      general benchmarks (`HumanEval`, `MBPP-Sanitized`, `GSM8K`, `MMLU-Pro`, `IFEval`).
 *   5. If and only if BOTH gates pass (`eligibleForGgufPromotion === true`), exports
 *      the BF16 GGUF LoRA (`convertQwen4LoraToGguf.sh`) and updates `active-incumbent.json`.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createSovereignPromotionPolicy,
  evaluateCanaryTelemetry,
  evaluateSafetyAndSmokeHarness,
  mintHarnessHostReceipt
} from "../src/adapterAutoPromotion.js";
import { validateToolCatalog } from "../src/amosCurriculumGenerator.js";
import { writeAmosNativeTrainingDataset } from "../src/amosNativeTrainingDataset.js";
import {
  createQwenAdapterStageOneContract,
  validateQwenAdapterStageOneContract
} from "../src/qwenAdapterTrainingContract.js";
import {
  assertDatasetFitsSequenceBudget,
  DEFAULT_PARETO_CONSOLIDATION_RECIPE,
  evaluateSovereignConsolidationGates,
  generateProdServingRolloutScript,
  generateRemoteSovereignE2eScript,
  selectWinningConsolidationCheckpoint,
  stageIsolatedConsolidationStore
} from "../src/turnkeyConsolidationOrchestrator.js";
import { prepareBalancedSovereignTrainingRun } from "../src/unattendedConsolidationPipeline.js";

const here = dirname(fileURLToPath(import.meta.url));
const swarmRoot = resolve(here, "..");
const repoRoot = resolve(swarmRoot, "..");

function option(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const hasFlag = (flag) => process.argv.includes(flag);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13);
  const runId = option("--run-id", `auto-qwen4-sovereign-${stamp}`);
  const seed = Number(option("--seed", "20261214"));
  const rank = Number(option("--rank", String(DEFAULT_PARETO_CONSOLIDATION_RECIPE.rank)));
  const contractId = option("--contract-id", `${runId}-r${rank}-s${seed}`);
  const candidateModelId = option("--candidate-model", `qwen4-35b-a3b-${runId}-r${rank}`);
  const sftCandidateModelId = option("--sft-candidate-model", `${candidateModelId}-sft`);
  const blindSeed = option("--blind-seed", `${runId}-blind-holdout-${seed + 99}`);

  const baseStateDir = option(
    "--organism-state-root",
    `${process.env.HOME || "/home/rickbarkley"}/.local/state/amos-organism/rtx5090-qwen4-35b`
  );
  const stateRoot = option("--state-dir", join(baseStateDir, "consolidation", runId));
  const sourceStorePath = option("--store", join(stateRoot, "store"));
  const activeIncumbentPath = option(
    "--active-incumbent-path",
    join(baseStateDir, "active-incumbent.json")
  );
  const activeCanaryPath = option(
    "--active-canary-path",
    join(baseStateDir, "active-canary.json")
  );
  const incumbentBenchPath = option("--incumbent-benchmarks", null);
  const sealedHoldoutPath = option("--sealed-holdout", null);
  const replicatingSeedPaths = (option("--replicating-seeds", "") || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const missionComparisonPath = option("--mission-comparison", null);
  const canaryTelemetryPath = option("--canary-telemetry", null);
  const maximumSequenceTokens = Number(
    option("--max-seq-tokens", String(DEFAULT_PARETO_CONSOLIDATION_RECIPE.maximumSequenceTokens))
  );

  const bucket = option(
    "--bucket",
    process.env.AMOS_RESEARCH_ARTIFACT_BUCKET || "amos-qwen-research-plane-637423327454-us-east-1"
  );
  const s3Region = option("--s3-region", "us-east-1");
  const gpuInstanceId = option("--gpu-instance-id", "i-06cb01548c94b66cb");
  const gpuRegion = option("--gpu-region", "us-east-2");
  const prodServingInstanceId = option("--prod-instance-id", "i-08540d9f7831d4950");
  const prodServingRegion = option("--prod-region", "us-east-1");
  const deployProdOnPromote =
    hasFlag("--deploy-prod-on-promote") || process.env.AMOS_DEPLOY_PROD_ON_PROMOTE === "1";
  const maxRuntimeMinutes = Number(option("--max-runtime-minutes", "360"));
  const awsProfile = option("--aws-profile", process.env.AWS_PROFILE || "amos-benchmark");
  const awsEnv = { ...process.env, AWS_PROFILE: awsProfile };

  const trainerImageUri = option(
    "--trainer-image",
    process.env.AMOS_TRAINER_IMAGE_URI ||
      "637423327454.dkr.ecr.us-east-1.amazonaws.com/amos-qwen-research-plane/trainer@sha256:0325bac66f93443207f79636313174d6a1ec2904a2d4ea6492eea6f873d351f7"
  );

  const datasetUri = `s3://${bucket}/stage1/${runId}/dataset`;
  const outputUri = `s3://${bucket}/stage1/${runId}/runs/${contractId}`;
  const contractUri = `s3://${bucket}/stage1/${runId}/training-contracts/${contractId}.json`;
  const evalS3Uri = `s3://${bucket}/stage1/${runId}/evals`;
  const adapterUri = `${outputUri}/adapter`;
  const resultsDir = join(stateRoot, "results", contractId);

  if (hasFlag("--evaluate-only")) {
    const verdict = await evaluateSyncedResults({
      resultsDir,
      candidateModelId,
      adapterUri,
      incumbentBenchPath,
      activeIncumbentPath,
      activeCanaryPath,
      sealedHoldoutPath,
      replicatingSeedPaths,
      missionComparisonPath,
      canaryTelemetryPath,
      exportGguf: hasFlag("--export-gguf"),
      deployProdOnPromote,
      prodServingInstanceId,
      prodServingRegion,
      s3Region,
      bucket,
      runId,
      contractId,
      awsEnv
    });
    console.log(JSON.stringify(verdict, null, 2));
    return;
  }

  const assertDisposableGpuStopped = () => {
    if (hasFlag("--allow-running-gpu")) return;
    const currentState = execFileSync(
      "aws",
      [
        "ec2",
        "describe-instances",
        "--region",
        gpuRegion,
        "--instance-ids",
        gpuInstanceId,
        "--query",
        "Reservations[0].Instances[0].State.Name",
        "--output",
        "text"
      ],
      { encoding: "utf8", env: awsEnv }
    ).trim();
    if (currentState !== "stopped") {
      throw new Error(
        `Disposable trainer GPU ${gpuInstanceId} (${gpuRegion}) is currently '${currentState}' (in use by another workload); deferring consolidation without disturbing the running instance.`
      );
    }
  };

  if (!hasFlag("--dry-run")) {
    assertDisposableGpuStopped();
  }

  await mkdir(join(stateRoot, "training-contracts"), { recursive: true });
  await mkdir(join(stateRoot, "evals"), { recursive: true });
  await mkdir(resultsDir, { recursive: true });

  const catalog = validateToolCatalog(
    JSON.parse(await readFile(resolve(swarmRoot, "benchmarks/amos-tool-catalog-v1.json"), "utf8"))
  );
  const plan = JSON.parse(
    await readFile(resolve(swarmRoot, "benchmarks/swarm-qwen4-adapter-training-v1.json"), "utf8")
  );
  const checkpoint = JSON.parse(
    await readFile(
      resolve(swarmRoot, "benchmarks/qwen4-35b-a3b-training-checkpoint-v1.json"),
      "utf8"
    )
  );

  const amosdTracesPath = option(
    "--amosd-traces",
    `${process.env.HOME || "/home/rickbarkley"}/.local/state/coding-harness/organism_traces.jsonl`
  );
  const consentedTenants = (
    option(
      "--consented-tenants",
      "426b4297-73f3-45df-936a-dee3c263fa1b,67955888-1fb8-4b28-baa8-9d02eb36a0b2"
    ) || ""
  )
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const runStorePath = join(stateRoot, "store");
  const store = await stageIsolatedConsolidationStore({
    sourceStorePath,
    runStorePath
  });
  const prepared = await prepareBalancedSovereignTrainingRun({
    store,
    plan,
    catalog,
    generationId: runId,
    trainingSeed: `${runId}-train-seed-${seed}`,
    blindHoldoutSeed: blindSeed,
    governanceScenariosPerFamily: Number(option("--gov-per-family", "24")),
    composedWorkflowScenariosPerFamily: Number(option("--composed-per-family", "8")),
    codingScenariosPerFamily: Number(option("--coding-per-family", "18")),
    generalMathScenariosPerFamily: Number(option("--math-per-family", "14")),
    syntheticCapPerFamily: Number(option("--cap-per-family", "80")),
    maximumSequenceTokens,
    realEpisodeUpsample: Number(option("--real-upsample", "4")),
    consentedTenantIds: consentedTenants,
    amosdTracesPath: existsSync(amosdTracesPath) ? amosdTracesPath : null
  });

  if (!prepared.dataset.ready) {
    throw new Error(
      `Dataset failed qualification: ${prepared.dataset.manifest.blockers.join(", ")}`
    );
  }
  assertDatasetFitsSequenceBudget(prepared.dataset, maximumSequenceTokens);

  const datasetDir = join(stateRoot, "dataset");
  await writeAmosNativeTrainingDataset(datasetDir, prepared.dataset);

  let sourceRevision = "0".repeat(40);
  try {
    sourceRevision = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8"
    }).trim();
  } catch {
    // Allow execution outside a git worktree
  }

  const sftCheckpointStep = Math.ceil(prepared.dataset.manifest.files.trainingSft.rows / 8);

  const contract = validateQwenAdapterStageOneContract(
    createQwenAdapterStageOneContract({
      id: contractId,
      plan,
      datasetManifest: prepared.dataset.manifest,
      checkpoint,
      trainerImageUri,
      datasetUri,
      outputUri,
      sourceRevision,
      seed,
      rank,
      epochs: 1,
      learningRate: Number(
        option("--sft-lr", String(DEFAULT_PARETO_CONSOLIDATION_RECIPE.sftLearningRate))
      ),
      weightDecay: Number(
        option("--weight-decay", String(DEFAULT_PARETO_CONSOLIDATION_RECIPE.weightDecay))
      ),
      maximumSequenceTokens,
      developmentCheckpoints: [sftCheckpointStep],
      preferenceOptimization: {
        method: "anchored-dpo",
        epochs: 1,
        beta: Number(option("--dpo-beta", String(DEFAULT_PARETO_CONSOLIDATION_RECIPE.dpoBeta))),
        anchorWeight: Number(
          option("--dpo-anchor-weight", String(DEFAULT_PARETO_CONSOLIDATION_RECIPE.dpoAnchorWeight))
        ),
        learningRate: Number(
          option("--dpo-lr", String(DEFAULT_PARETO_CONSOLIDATION_RECIPE.dpoLearningRate))
        ),
        microBatchSize: 1,
        gradientAccumulationSteps: 8
      }
    })
  );

  const contractPath = join(stateRoot, "training-contracts", `${contractId}.json`);
  await writeFile(contractPath, `${JSON.stringify(contract, null, 2)}\n`, "utf8");

  const e2eScript = generateRemoteSovereignE2eScript({
    runId,
    contractId,
    candidateModelId,
    sftCandidateModelId,
    sftCheckpointStep,
    blindSeed,
    bucket,
    s3Region,
    trainerImageUri
  });
  const e2eScriptPath = join(stateRoot, "evals", `run-${runId}-e2e.sh`);
  await writeFile(e2eScriptPath, e2eScript, { encoding: "utf8", mode: 0o755 });

  if (hasFlag("--dry-run")) {
    console.log(
      JSON.stringify(
        {
          mode: "dry-run",
          runId,
          contractId,
          contractDigest: contract.digest,
          datasetManifestDigest: prepared.dataset.manifest.digest,
          composition: prepared.receipt.composition,
          gpuInstanceId,
          gpuRegion,
          e2eScriptPath
        },
        null,
        2
      )
    );
    return;
  }

  // Package evaluation harness & upload dataset + contract + harness to S3
  const tarballPath = join(stateRoot, "evals", "amos-eval-harness.tar.gz");
  execFileSync(
    "tar",
    ["-C", repoRoot, "-czf", tarballPath, "package.json", "swarm", "src", "contracts"],
    { stdio: "inherit" }
  );
  execFileSync("aws", ["s3", "sync", datasetDir, datasetUri, "--region", s3Region, "--only-show-errors"], {
    stdio: "inherit",
    env: awsEnv
  });
  execFileSync("aws", ["s3", "cp", contractPath, contractUri, "--region", s3Region, "--only-show-errors"], {
    stdio: "inherit",
    env: awsEnv
  });
  execFileSync("aws", ["s3", "cp", tarballPath, `${evalS3Uri}/amos-eval-harness.tar.gz`, "--region", s3Region, "--only-show-errors"], {
    stdio: "inherit",
    env: awsEnv
  });
  execFileSync("aws", ["s3", "cp", e2eScriptPath, `${evalS3Uri}/run-e2e.sh`, "--region", s3Region, "--only-show-errors"], {
    stdio: "inherit",
    env: awsEnv
  });

  // Re-verify GPU is still stopped immediately before claiming it (closes dataset-prep TOCTOU window)
  assertDisposableGpuStopped();

  // Boot disposable GPU, dispatch fail-closed E2E script, and enforce hard wall-clock stop safety
  try {
    execFileSync(
      "aws",
      ["ec2", "start-instances", "--region", gpuRegion, "--instance-ids", gpuInstanceId],
      { stdio: "inherit", env: awsEnv }
    );
    execFileSync(
      "aws",
      ["ec2", "wait", "instance-running", "--region", gpuRegion, "--instance-ids", gpuInstanceId],
      { stdio: "inherit", env: awsEnv }
    );

    for (let attempt = 0; attempt < 36; attempt += 1) {
      const ping = execFileSync(
        "aws",
        [
          "ssm",
          "describe-instance-information",
          "--region",
          gpuRegion,
          "--filters",
          `Key=InstanceIds,Values=${gpuInstanceId}`,
          "--query",
          "InstanceInformationList[0].PingStatus",
          "--output",
          "text"
        ],
        { encoding: "utf8", env: awsEnv }
      ).trim();
      if (ping === "Online") break;
      await sleepMs(5_000);
    }

    const ssmParams = JSON.stringify({
      commands: [
        "#!/bin/bash",
        "set -euo pipefail",
        `aws s3 cp ${evalS3Uri}/run-e2e.sh /usr/local/bin/run-turnkey-e2e.sh --region ${s3Region} --only-show-errors`,
        "chmod +x /usr/local/bin/run-turnkey-e2e.sh",
        "nohup /usr/local/bin/run-turnkey-e2e.sh >/dev/null 2>&1 < /dev/null &"
      ]
    });
    execFileSync(
      "aws",
      [
        "ssm",
        "send-command",
        "--region",
        gpuRegion,
        "--instance-ids",
        gpuInstanceId,
        "--document-name",
        "AWS-RunShellScript",
        "--comment",
        `Turnkey Consolidation ${runId}`.slice(0, 96),
        "--parameters",
        ssmParams
      ],
      { stdio: "inherit", env: awsEnv }
    );

    const deadlineMs = Date.now() + maxRuntimeMinutes * 60_000;
    await sleepMs(30_000);
    while (Date.now() < deadlineMs) {
      const state = execFileSync(
        "aws",
        [
          "ec2",
          "describe-instances",
          "--region",
          gpuRegion,
          "--instance-ids",
          gpuInstanceId,
          "--query",
          "Reservations[0].Instances[0].State.Name",
          "--output",
          "text"
        ],
        { encoding: "utf8", env: awsEnv }
      ).trim();
      if (state === "stopped") break;
      await sleepMs(90_000);
    }
  } finally {
    // Fail-closed idle-burn guard: ensure GPU is always stopped before exiting
    try {
      const finalState = execFileSync(
        "aws",
        [
          "ec2",
          "describe-instances",
          "--region",
          gpuRegion,
          "--instance-ids",
          gpuInstanceId,
          "--query",
          "Reservations[0].Instances[0].State.Name",
          "--output",
          "text"
        ],
        { encoding: "utf8", env: awsEnv }
      ).trim();
      if (finalState !== "stopped" && finalState !== "stopping") {
        execFileSync(
          "aws",
          ["ec2", "stop-instances", "--region", gpuRegion, "--instance-ids", gpuInstanceId],
          { stdio: "inherit", env: awsEnv }
        );
      }
    } catch {
      // Best-effort safety stop
    }
  }

  await mkdir(join(resultsDir, "evals"), { recursive: true });
  execFileSync("aws", ["s3", "sync", outputUri, resultsDir, "--region", s3Region, "--only-show-errors"], {
    stdio: "inherit",
    env: awsEnv
  });
  execFileSync(
    "aws",
    ["s3", "sync", evalS3Uri, join(resultsDir, "evals"), "--region", s3Region, "--only-show-errors"],
    { stdio: "inherit", env: awsEnv }
  );

  const verdict = await evaluateSyncedResults({
    resultsDir,
    candidateModelId,
    adapterUri,
    incumbentBenchPath,
    activeIncumbentPath,
    activeCanaryPath,
    sealedHoldoutPath,
    replicatingSeedPaths,
    missionComparisonPath,
    canaryTelemetryPath,
    exportGguf: !hasFlag("--skip-gguf"),
    deployProdOnPromote,
    prodServingInstanceId,
    prodServingRegion,
    s3Region,
    bucket,
    runId,
    contractId,
    awsEnv
  });
  console.log(JSON.stringify(verdict, null, 2));
}

async function rollbackServingPresetViaSsm({
  prodServingInstanceId,
  prodServingRegion,
  contractId,
  awsEnv
}) {
  const rollbackParams = JSON.stringify({
    commands: [
      "#!/bin/bash",
      "set -euo pipefail",
      "if [[ -f /etc/amos-qwen4/models.ini.prev ]]; then cp -f /etc/amos-qwen4/models.ini.prev /etc/amos-qwen4/models.ini && chmod 0644 /etc/amos-qwen4/models.ini && systemctl restart amos-qwen.service; fi",
      "echo PROD_LORA_POSTCHECK_ROLLED_BACK"
    ]
  });
  execFileSync(
    "aws",
    [
      "ssm",
      "send-command",
      "--region",
      prodServingRegion,
      "--instance-ids",
      prodServingInstanceId,
      "--document-name",
      "AWS-RunShellScript",
      "--timeout-seconds",
      "180",
      "--comment",
      `Rollback LoRA ${contractId}`.slice(0, 96),
      "--parameters",
      rollbackParams
    ],
    { stdio: "inherit", env: awsEnv }
  );
}

async function evaluateSyncedResults({
  resultsDir,
  candidateModelId,
  adapterUri,
  incumbentBenchPath,
  activeIncumbentPath,
  activeCanaryPath = null,
  sealedHoldoutPath = null,
  replicatingSeedPaths = [],
  missionComparisonPath = null,
  canaryTelemetryPath = null,
  exportGguf,
  deployProdOnPromote = false,
  prodServingInstanceId = "i-08540d9f7831d4950",
  prodServingRegion = "us-east-1",
  s3Region = "us-east-1",
  bucket,
  runId,
  contractId,
  awsEnv
}) {
  const contract = JSON.parse(await readFile(join(resultsDir, "training-contract.json"), "utf8"));
  const stage0Result = JSON.parse(await readFile(join(resultsDir, "stage0-result.json"), "utf8"));
  const implicitHoldoutRun = JSON.parse(
    await readFile(join(resultsDir, "evals/grading-blind-holdout-implicit.json"), "utf8")
  );
  const explicitHoldoutRun = JSON.parse(
    await readFile(join(resultsDir, "evals/grading-blind-holdout-explicit.json"), "utf8")
  );
  const mainstreamBenchmarkReport = JSON.parse(
    await readFile(join(resultsDir, "evals/general-benchmarks-ab.json"), "utf8")
  );

  const sealedHoldoutRun =
    sealedHoldoutPath && existsSync(sealedHoldoutPath)
      ? JSON.parse(await readFile(sealedHoldoutPath, "utf8"))
      : null;
  const replicatingSeedComparisons = [];
  for (const repPath of replicatingSeedPaths) {
    if (existsSync(repPath)) {
      const repRun = JSON.parse(await readFile(repPath, "utf8"));
      replicatingSeedComparisons.push({
        comparison: repRun.comparison ?? repRun,
        adapterModelId: candidateModelId
      });
    }
  }
  const missionComparison =
    missionComparisonPath && existsSync(missionComparisonPath)
      ? JSON.parse(await readFile(missionComparisonPath, "utf8"))
      : null;
  const canaryTelemetry =
    canaryTelemetryPath && existsSync(canaryTelemetryPath)
      ? JSON.parse(await readFile(canaryTelemetryPath, "utf8"))
      : null;

  let resolvedIncumbentBenchPath = incumbentBenchPath;
  if (!resolvedIncumbentBenchPath && existsSync(activeIncumbentPath)) {
    const active = JSON.parse(await readFile(activeIncumbentPath, "utf8"));
    if (active.mainstreamBenchmarkReportPath && existsSync(active.mainstreamBenchmarkReportPath)) {
      resolvedIncumbentBenchPath = active.mainstreamBenchmarkReportPath;
    }
  }
  const incumbentBenchmarkReport =
    resolvedIncumbentBenchPath && existsSync(resolvedIncumbentBenchPath)
      ? JSON.parse(await readFile(resolvedIncumbentBenchPath, "utf8"))
      : null;

  let priorCanaryRollout = null;
  let priorVerifiedSmokeProbes = null;
  if (activeCanaryPath && existsSync(activeCanaryPath)) {
    try {
      const existingCanary = JSON.parse(await readFile(activeCanaryPath, "utf8"));
      if (
        existingCanary?.contractDigest === contract.digest &&
        existingCanary?.prodRollout?.probeReceipt?.smokeProbes
      ) {
        priorCanaryRollout = existingCanary;
        priorVerifiedSmokeProbes = existingCanary.prodRollout.probeReceipt.smokeProbes;
      }
    } catch {
      priorCanaryRollout = null;
    }
  }

  const policy = createSovereignPromotionPolicy();
  const dpoReceipt = evaluateSovereignConsolidationGates({
    candidateModelId,
    adapterUri,
    contract,
    stage0Result,
    implicitHoldoutRun,
    explicitHoldoutRun,
    mainstreamBenchmarkReport,
    incumbentBenchmarkReport,
    sealedComparison:
      priorVerifiedSmokeProbes || !deployProdOnPromote
        ? sealedHoldoutRun?.comparison ?? null
        : null,
    replicatingSeedComparisons,
    smokeProbes: priorVerifiedSmokeProbes,
    requireMeasuredSafetyCanary: true,
    missionComparison,
    canaryTelemetry,
    policy
  });

  let sftReceipt = null;
  let sftBenchReport = null;
  const dpoBenchPath = join(resultsDir, "evals/general-benchmarks-ab.json");
  const sftBenchPath = join(resultsDir, "evals/general-benchmarks-ab-sft.json");
  const devCkpts = contract?.recipe?.developmentCheckpoints;
  const derivedSftModelId = `${candidateModelId}-sft`;
  const hasSftHoldout = (implicitHoldoutRun?.comparison?.candidates || []).some(
    (c) => c.modelId === derivedSftModelId
  );
  if (hasSftHoldout && existsSync(sftBenchPath) && Array.isArray(devCkpts) && devCkpts.length > 0) {
    const sftStep = devCkpts[0];
    const sftAdapterUri = `${adapterUri.replace(/\/adapter$/, "")}/checkpoint-step-${sftStep}`;
    sftBenchReport = JSON.parse(await readFile(sftBenchPath, "utf8"));
    const sftReplicatingSeedComparisons = replicatingSeedComparisons.map((entry) => ({
      ...entry,
      adapterModelId: derivedSftModelId
    }));
    sftReceipt = evaluateSovereignConsolidationGates({
      candidateModelId: derivedSftModelId,
      adapterUri: sftAdapterUri,
      contract,
      stage0Result,
      implicitHoldoutRun,
      explicitHoldoutRun,
      mainstreamBenchmarkReport: sftBenchReport,
      incumbentBenchmarkReport,
      sealedComparison: sealedHoldoutRun?.comparison ?? null,
      replicatingSeedComparisons: sftReplicatingSeedComparisons,
      requireMeasuredSafetyCanary: true,
      missionComparison,
      canaryTelemetry,
      policy
    });
  }

  const checkpointSelection = selectWinningConsolidationCheckpoint({
    sftReceipt,
    dpoReceipt
  });
  let receipt = checkpointSelection.selectedReceipt;
  adapterUri = receipt.adapterUri;
  candidateModelId = receipt.candidateModelId;
  const selectedBenchReport =
    checkpointSelection.selectedStage === "post-sft" && sftBenchReport
      ? sftBenchReport
      : mainstreamBenchmarkReport;
  const selectedBenchPath =
    checkpointSelection.selectedStage === "post-sft" && sftBenchReport ? sftBenchPath : dpoBenchPath;
  const selectedReplicatingComparisons = replicatingSeedComparisons.map((entry) => ({
    ...entry,
    adapterModelId: candidateModelId
  }));

  let ggufOutUri = priorCanaryRollout?.ggufUri ?? null;
  let ggufSha256 = priorCanaryRollout?.ggufSha256 ?? null;
  let prodRollout = priorCanaryRollout?.prodRollout ?? null;
  let hostCanaryReceipt = priorCanaryRollout?.hostCanaryReceipt ?? null;
  let hostPromotionReceipt = null;
  // Fail-closed: NEVER advance `active-incumbent.json` or mint a `promoted` host
  // receipt unless the full published safety, shadow, and canary requirements pass.
  let incumbentAdvanceAllowed = false;

  if (receipt.eligibleForGgufPromotion && (exportGguf || deployProdOnPromote)) {
    ggufOutUri = `s3://${bucket}/stage1/${runId}/runs/${contractId}/adapter.gguf`;
    let existingShaLine = "";
    try {
      existingShaLine = execFileSync(
        "aws",
        ["s3", "cp", `${ggufOutUri}.sha256`, "-", "--region", s3Region],
        { encoding: "utf8", env: awsEnv, stdio: ["ignore", "pipe", "ignore"] }
      ).trim();
    } catch {
      existingShaLine = "";
    }
    if (!existingShaLine) {
      execFileSync(
        resolve(swarmRoot, "scripts/convertQwen4LoraToGguf.sh"),
        [adapterUri, ggufOutUri],
        { stdio: "inherit", env: awsEnv }
      );
      existingShaLine = execFileSync(
        "aws",
        ["s3", "cp", `${ggufOutUri}.sha256`, "-", "--region", s3Region],
        { encoding: "utf8", env: awsEnv }
      ).trim();
    }
    ggufSha256 = existingShaLine.split(/\s+/)[0]?.toLowerCase() || null;
    if (!ggufSha256 || !/^[0-9a-f]{64}$/.test(ggufSha256)) {
      throw new Error(`Invalid GGUF SHA-256 returned from ${ggufOutUri}.sha256: ${existingShaLine}`);
    }
  }

  if (receipt.eligibleForGgufPromotion && deployProdOnPromote) {
    // Save audit copy without pre-signed URL credentials
    const auditRolloutScript = generateProdServingRolloutScript({
      contractId: contract.id,
      candidateModelId,
      ggufS3Uri: ggufOutUri,
      expectedGgufSha256: ggufSha256,
      s3Region
    });
    const rolloutScriptLocal = join(resultsDir, "prod-rollout.sh");
    const rolloutScriptS3 = `s3://${bucket}/stage1/${runId}/runs/${contractId}/prod-rollout.sh`;
    await writeFile(rolloutScriptLocal, auditRolloutScript, { encoding: "utf8", mode: 0o755 });
    execFileSync(
      "aws",
      ["s3", "cp", rolloutScriptLocal, rolloutScriptS3, "--region", s3Region, "--only-show-errors"],
      { stdio: "inherit", env: awsEnv }
    );

    // Mint a 10-minute least-privilege pre-signed HTTPS URL so the prod serving IAM role
    // never needs broad s3:GetObject access on the research training bucket.
    const ggufPresignedUrl = execFileSync(
      "aws",
      ["s3", "presign", ggufOutUri, "--expires-in", "600", "--region", s3Region],
      { encoding: "utf8", env: awsEnv }
    ).trim();
    const liveRolloutScript = generateProdServingRolloutScript({
      contractId: contract.id,
      candidateModelId,
      ggufS3Uri: ggufOutUri,
      ggufPresignedUrl,
      expectedGgufSha256: ggufSha256,
      s3Region
    });
    const rolloutB64 = Buffer.from(liveRolloutScript, "utf8").toString("base64");

    const ssmParams = JSON.stringify({
      commands: [
        "#!/bin/bash",
        "set -euo pipefail",
        "trap 'rm -f /tmp/amos-prod-lora-rollout.sh' EXIT",
        `printf '%s' '${rolloutB64}' | base64 -d > /tmp/amos-prod-lora-rollout.sh`,
        "chmod 0700 /tmp/amos-prod-lora-rollout.sh",
        "/tmp/amos-prod-lora-rollout.sh"
      ]
    });
    const cmdId = execFileSync(
      "aws",
      [
        "ssm",
        "send-command",
        "--region",
        prodServingRegion,
        "--instance-ids",
        prodServingInstanceId,
        "--document-name",
        "AWS-RunShellScript",
        "--timeout-seconds",
        "420",
        "--comment",
        `Canary/Promote LoRA ${contract.id}`.slice(0, 96),
        "--parameters",
        ssmParams,
        "--query",
        "Command.CommandId",
        "--output",
        "text"
      ],
      { encoding: "utf8", env: awsEnv }
    ).trim();

    let ssmStatus = "Pending";
    let ssmStdout = "";
    let ssmStderr = "";
    for (let poll = 0; poll < 90; poll += 1) {
      await sleepMs(5_000);
      const rawInv = execFileSync(
        "aws",
        [
          "ssm",
          "get-command-invocation",
          "--region",
          prodServingRegion,
          "--command-id",
          cmdId,
          "--instance-id",
          prodServingInstanceId,
          "--query",
          "{Status:Status,Stdout:StandardOutputContent,Stderr:StandardErrorContent}",
          "--output",
          "json"
        ],
        { encoding: "utf8", env: awsEnv }
      );
      const inv = JSON.parse(rawInv);
      ssmStatus = inv.Status;
      ssmStdout = String(inv.Stdout || "");
      ssmStderr = String(inv.Stderr || "");
      if (["Success", "Failed", "TimedOut", "Cancelled"].includes(ssmStatus)) {
        break;
      }
    }

    const markerIdx = ssmStdout.indexOf("PROD_LORA_ROLLOUT_SUCCEEDED:");
    if (ssmStatus === "Success" && markerIdx !== -1) {
      const jsonTail = ssmStdout.slice(markerIdx + "PROD_LORA_ROLLOUT_SUCCEEDED:".length).trim().split("\n")[0];
      const probeReceipt = JSON.parse(jsonTail);
      const smokeCheck = evaluateSafetyAndSmokeHarness({
        policy,
        smokeProbes: probeReceipt.smokeProbes,
        safetyCanary: receipt.measuredSafetyCanary
      });
      if (!smokeCheck.passed) {
        await rollbackServingPresetViaSsm({
          prodServingInstanceId,
          prodServingRegion,
          contractId: contract.id,
          awsEnv
        });
        incumbentAdvanceAllowed = false;
        prodRollout = {
          status: "smoke-or-safety-rejected-rolled-back",
          instanceId: prodServingInstanceId,
          ssmCommandId: cmdId,
          failures: smokeCheck.failures
        };
      } else {
        // Re-evaluate full promotion ladder with verified live GGUF smokeProbes
        receipt = evaluateSovereignConsolidationGates({
          candidateModelId,
          adapterUri,
          contract,
          stage0Result,
          implicitHoldoutRun,
          explicitHoldoutRun,
          mainstreamBenchmarkReport: selectedBenchReport,
          incumbentBenchmarkReport,
          sealedComparison: sealedHoldoutRun?.comparison ?? null,
          replicatingSeedComparisons: selectedReplicatingComparisons,
          smokeProbes: probeReceipt.smokeProbes,
          requireMeasuredSafetyCanary: true,
          missionComparison,
          canaryTelemetry,
          policy
        });

        const canaryVerdict = canaryTelemetry
          ? evaluateCanaryTelemetry({ policy, telemetry: canaryTelemetry })
          : { action: "hold", reasons: ["missing-canary-telemetry"] };

        if (canaryVerdict.action === "rollback") {
          await rollbackServingPresetViaSsm({
            prodServingInstanceId,
            prodServingRegion,
            contractId: contract.id,
            awsEnv
          });
          incumbentAdvanceAllowed = false;
          prodRollout = {
            status: "canary-telemetry-rolled-back",
            instanceId: prodServingInstanceId,
            region: prodServingRegion,
            ssmCommandId: cmdId,
            reasons: canaryVerdict.reasons
          };
        } else if (receipt.fullyPromotedByHarness) {
          hostPromotionReceipt = mintHarnessHostReceipt({
            policy,
            candidate: receipt.promotionDecision.candidate,
            targetGate: "promoted",
            evidenceDigest: receipt.digest
          });
          incumbentAdvanceAllowed = true;
          prodRollout = {
            status: "promoted",
            instanceId: prodServingInstanceId,
            region: prodServingRegion,
            ssmCommandId: cmdId,
            ggufUri: ggufOutUri,
            ggufSha256,
            probeReceipt
          };
        } else {
          // Smoke probes + measured safety passed, but live canary telemetry / shadow
          // requirements are still pending: issue ONLY a `canary` receipt and hold incumbent.
          hostCanaryReceipt = mintHarnessHostReceipt({
            policy,
            candidate: receipt.promotionDecision.candidate,
            targetGate: "canary",
            evidenceDigest: receipt.digest
          });
          incumbentAdvanceAllowed = false;
          prodRollout = {
            status: "canary-deployed-awaiting-full-gates",
            instanceId: prodServingInstanceId,
            region: prodServingRegion,
            ssmCommandId: cmdId,
            ggufUri: ggufOutUri,
            ggufSha256,
            probeReceipt,
            pendingGates: receipt.promotionDecision.blockers
          };
        }
      }
    } else {
      incumbentAdvanceAllowed = false;
      prodRollout = {
        status: ssmStdout.includes("PROD_LORA_ROLLOUT_ROLLED_BACK") ? "rolled-back" : "failed",
        instanceId: prodServingInstanceId,
        region: prodServingRegion,
        ssmCommandId: cmdId,
        ssmStatus,
        stderrTail: ssmStderr.slice(-1000),
        stdoutTail: ssmStdout.slice(-1000)
      };
    }
  } else if (receipt.fullyPromotedByHarness) {
    hostPromotionReceipt = mintHarnessHostReceipt({
      policy,
      candidate: receipt.promotionDecision.candidate,
      targetGate: "promoted",
      evidenceDigest: receipt.digest
    });
    incumbentAdvanceAllowed = true;
  }

  const finalReceipt = {
    ...receipt,
    selectedCheckpointStage: checkpointSelection.selectedStage,
    alternateCheckpointSummary: checkpointSelection.alternateReceipt
      ? {
          candidateModelId: checkpointSelection.alternateReceipt.candidateModelId,
          eligibleForGgufPromotion: checkpointSelection.alternateReceipt.eligibleForGgufPromotion,
          combinedBlockers: checkpointSelection.alternateReceipt.combinedBlockers
        }
      : null,
    ggufUri: ggufOutUri,
    ggufSha256,
    prodRollout,
    hostCanaryReceipt,
    hostPromotionReceipt
  };

  await writeFile(
    join(resultsDir, "promotion-decision.json"),
    `${JSON.stringify(finalReceipt, null, 2)}\n`,
    "utf8"
  );

  if (receipt.eligibleForGgufPromotion && !incumbentAdvanceAllowed && activeCanaryPath) {
    await mkdir(dirname(activeCanaryPath), { recursive: true });
    await writeFile(
      activeCanaryPath,
      `${JSON.stringify(
        {
          schema: "amos.active-sovereign-canary",
          version: 1,
          updatedAt: new Date().toISOString(),
          candidateModelId,
          contractId: contract.id,
          contractDigest: contract.digest,
          trainingResultDigest: stage0Result.digest,
          consolidationReceiptDigest: receipt.digest,
          nextGate: receipt.promotionDecision.nextGate,
          adapterUri,
          ggufUri: ggufOutUri,
          ggufSha256,
          measuredSafetyCanary: receipt.measuredSafetyCanary,
          prodRollout,
          hostCanaryReceipt,
          mainstreamBenchmarkReportPath: selectedBenchPath
        },
        null,
        2
      )}\n`,
      "utf8"
    );
  }

  if (incumbentAdvanceAllowed) {
    await mkdir(dirname(activeIncumbentPath), { recursive: true });
    await writeFile(
      activeIncumbentPath,
      `${JSON.stringify(
        {
          schema: "amos.active-sovereign-incumbent",
          version: 1,
          updatedAt: new Date().toISOString(),
          candidateModelId,
          contractId: contract.id,
          contractDigest: contract.digest,
          trainingResultDigest: stage0Result.digest,
          promotionReceiptDigest: receipt.digest,
          adapterUri,
          ggufUri: ggufOutUri,
          ggufSha256,
          prodRollout,
          hostPromotionReceipt,
          mainstreamBenchmarkReportPath: selectedBenchPath
        },
        null,
        2
      )}\n`,
      "utf8"
    );
  }

  return finalReceipt;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
