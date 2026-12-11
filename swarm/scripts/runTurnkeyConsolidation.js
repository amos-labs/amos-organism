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
import { validateToolCatalog } from "../src/amosCurriculumGenerator.js";
import { writeAmosNativeTrainingDataset } from "../src/amosNativeTrainingDataset.js";
import {
  createQwenAdapterStageOneContract,
  validateQwenAdapterStageOneContract
} from "../src/qwenAdapterTrainingContract.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";
import {
  DEFAULT_PARETO_CONSOLIDATION_RECIPE,
  evaluateSovereignConsolidationGates,
  generateRemoteSovereignE2eScript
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
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const runId = option("--run-id", `auto-qwen4-sovereign-${stamp}`);
  const seed = Number(option("--seed", "20261214"));
  const rank = Number(option("--rank", String(DEFAULT_PARETO_CONSOLIDATION_RECIPE.rank)));
  const contractId = option("--contract-id", `${runId}-r${rank}-s${seed}`);
  const candidateModelId = option("--candidate-model", `qwen4-35b-a3b-${runId}-r${rank}`);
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
  const incumbentBenchPath = option("--incumbent-benchmarks", null);

  const bucket = option(
    "--bucket",
    process.env.AMOS_RESEARCH_ARTIFACT_BUCKET || "amos-qwen-research-plane-637423327454-us-east-1"
  );
  const s3Region = option("--s3-region", "us-east-1");
  const gpuInstanceId = option("--gpu-instance-id", "i-06cb01548c94b66cb");
  const gpuRegion = option("--gpu-region", "us-east-2");
  const maxRuntimeMinutes = Number(option("--max-runtime-minutes", "270"));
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
      exportGguf: hasFlag("--export-gguf"),
      bucket,
      runId,
      contractId,
      awsEnv
    });
    console.log(JSON.stringify(verdict, null, 2));
    return;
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

  const store = await openSwarmLearningStore(sourceStorePath);
  const prepared = await prepareBalancedSovereignTrainingRun({
    store,
    plan,
    catalog,
    generationId: runId,
    trainingSeed: `${runId}-train-seed-${seed}`,
    blindHoldoutSeed: blindSeed,
    governanceScenariosPerFamily: Number(option("--gov-per-family", "28")),
    codingScenariosPerFamily: Number(option("--coding-per-family", "12")),
    generalMathScenariosPerFamily: Number(option("--math-per-family", "12")),
    syntheticCapPerFamily: Number(option("--cap-per-family", "80")),
    realEpisodeUpsample: Number(option("--real-upsample", "4")),
    consentedTenantIds: consentedTenants,
    amosdTracesPath: existsSync(amosdTracesPath) ? amosdTracesPath : null
  });

  if (!prepared.dataset.ready) {
    throw new Error(
      `Dataset failed qualification: ${prepared.dataset.manifest.blockers.join(", ")}`
    );
  }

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
    exportGguf: !hasFlag("--skip-gguf"),
    bucket,
    runId,
    contractId,
    awsEnv
  });
  console.log(JSON.stringify(verdict, null, 2));
}

async function evaluateSyncedResults({
  resultsDir,
  candidateModelId,
  adapterUri,
  incumbentBenchPath,
  activeIncumbentPath,
  exportGguf,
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

  const receipt = evaluateSovereignConsolidationGates({
    candidateModelId,
    adapterUri,
    contract,
    stage0Result,
    implicitHoldoutRun,
    explicitHoldoutRun,
    mainstreamBenchmarkReport,
    incumbentBenchmarkReport
  });

  await writeFile(
    join(resultsDir, "promotion-decision.json"),
    `${JSON.stringify(receipt, null, 2)}\n`,
    "utf8"
  );

  let ggufOutUri = null;
  if (receipt.eligibleForGgufPromotion && exportGguf) {
    ggufOutUri = `s3://${bucket}/stage1/${runId}/runs/${contractId}/adapter.gguf`;
    execFileSync(
      resolve(swarmRoot, "scripts/convertQwen4LoraToGguf.sh"),
      [adapterUri, ggufOutUri],
      { stdio: "inherit", env: awsEnv }
    );
  }

  if (receipt.eligibleForGgufPromotion) {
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
          mainstreamBenchmarkReportPath: join(resultsDir, "evals/general-benchmarks-ab.json")
        },
        null,
        2
      )}\n`,
      "utf8"
    );
  }

  return receipt;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
