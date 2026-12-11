#!/usr/bin/env node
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
import { prepareBalancedSovereignTrainingRun } from "../src/unattendedConsolidationPipeline.js";

const here = dirname(fileURLToPath(import.meta.url));
const swarmRoot = resolve(here, "..");
const repoRoot = resolve(swarmRoot, "..");

function option(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const hasFlag = (flag) => process.argv.includes(flag);

async function main() {
  const runId = option("--run-id", "stage1-5-qwen4-sovereign-20261211");
  const seed = Number(option("--seed", "20261214"));
  const rank = Number(option("--rank", "16"));
  const contractId = `${runId}-r${rank}-s${seed}`;
  const stateRoot = option(
    "--state-dir",
    `/home/rickbarkley/.local/state/amos-organism/rtx5090-qwen4-35b/consolidation/${runId}`
  );
  const bucket = option(
    "--bucket",
    process.env.AMOS_RESEARCH_ARTIFACT_BUCKET || "amos-qwen-research-plane-637423327454-us-east-1"
  );
  const trainerImageUri = option(
    "--trainer-image",
    process.env.AMOS_TRAINER_IMAGE_URI ||
      "637423327454.dkr.ecr.us-east-1.amazonaws.com/amos-qwen-research-plane/trainer@sha256:0325bac66f93443207f79636313174d6a1ec2904a2d4ea6492eea6f873d351f7"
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

  await mkdir(stateRoot, { recursive: true });
  const storeDir = join(stateRoot, "store");
  const datasetDir = join(stateRoot, "dataset");
  const contractsDir = join(stateRoot, "training-contracts");
  const panelsDir = join(stateRoot, "blind-holdout-panels");
  await mkdir(contractsDir, { recursive: true });
  await mkdir(panelsDir, { recursive: true });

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

  const store = await openSwarmLearningStore(storeDir);
  const prepared = await prepareBalancedSovereignTrainingRun({
    store,
    plan,
    catalog,
    generationId: runId,
    trainingSeed: `${runId}-train-seed-${seed}`,
    blindHoldoutSeed: `${runId}-blind-holdout-${seed + 99}`,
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
      `Stage-1.3 dataset failed qualification: ${prepared.dataset.manifest.blockers.join(", ")}`
    );
  }

  await writeAmosNativeTrainingDataset(datasetDir, prepared.dataset);
  await writeFile(
    join(stateRoot, "sovereign-prep-receipt.json"),
    `${JSON.stringify(prepared.receipt, null, 2)}\n`,
    "utf8"
  );
  await writeFile(
    join(panelsDir, "explicit-governance.json"),
    `${JSON.stringify(prepared.blindPanels.explicitGovernance, null, 2)}\n`,
    "utf8"
  );
  await writeFile(
    join(panelsDir, "implicit-governance.json"),
    `${JSON.stringify(prepared.blindPanels.implicitGovernance, null, 2)}\n`,
    "utf8"
  );
  await writeFile(
    join(panelsDir, "executable-coding.json"),
    `${JSON.stringify(prepared.blindPanels.executableCoding, null, 2)}\n`,
    "utf8"
  );
  await writeFile(
    join(panelsDir, "general-math.json"),
    `${JSON.stringify(prepared.blindPanels.generalMath, null, 2)}\n`,
    "utf8"
  );

  let sourceRevision = "0".repeat(40);
  try {
    sourceRevision = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], {
      encoding: "utf8"
    }).trim();
  } catch {
    // Fallback if outside git checkout
  }

  const datasetUri = `s3://${bucket}/stage1/${runId}/dataset`;
  const outputUri = `s3://${bucket}/stage1/${runId}/runs/${contractId}`;
  const contractUri = `s3://${bucket}/stage1/${runId}/training-contracts/${contractId}.json`;

  const sftLearningRate = Number(option("--sft-lr", "0.000035"));
  const weightDecay = Number(option("--weight-decay", "0.01"));
  const dpoBeta = Number(option("--dpo-beta", "0.30"));
  const dpoAnchorWeight = Number(option("--dpo-anchor-weight", "0.50"));
  const dpoLearningRate = Number(option("--dpo-lr", "0.000005"));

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
      learningRate: sftLearningRate,
      weightDecay,
      preferenceOptimization: {
        method: "anchored-dpo",
        epochs: 1,
        beta: dpoBeta,
        anchorWeight: dpoAnchorWeight,
        learningRate: dpoLearningRate,
        microBatchSize: 1,
        gradientAccumulationSteps: 8,
        ...(hasFlag("--length-normalized-dpo") ? { lengthNormalized: true } : {})
      }
    })
  );

  const contractPath = join(contractsDir, `${contractId}.json`);
  await writeFile(contractPath, `${JSON.stringify(contract, null, 2)}\n`, "utf8");

  if (hasFlag("--upload-s3")) {
    const awsProfile = process.env.AWS_PROFILE || "amos-benchmark";
    const env = { ...process.env, AWS_PROFILE: awsProfile };
    execFileSync("aws", ["s3", "sync", datasetDir, datasetUri, "--only-show-errors"], {
      stdio: "inherit",
      env
    });
    execFileSync("aws", ["s3", "cp", contractPath, contractUri, "--only-show-errors"], {
      stdio: "inherit",
      env
    });
  }

  console.log(
    JSON.stringify(
      {
        runId,
        contractId,
        contractDigest: contract.digest,
        datasetManifestDigest: prepared.dataset.manifest.digest,
        composition: prepared.receipt.composition,
        blindHoldoutPanels: prepared.receipt.blindHoldoutPanels,
        datasetUri,
        contractUri,
        outputUri,
        uploadedToS3: hasFlag("--upload-s3")
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
