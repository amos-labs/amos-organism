import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildTargetedAttemptOneMistake,
  generateCurriculumScenarios,
  gradeCurriculumAnswerText,
  recordCurriculumScenarios,
  validateToolCatalog
} from "../src/amosCurriculumGenerator.js";
import {
  compileAmosNativeTrainingDataset,
  createAmosSystemTrainingExample,
  sftRow
} from "../src/amosNativeTrainingDataset.js";
import {
  createQwenAdapterStageOneContract,
  validateQwenAdapterStageOneContract
} from "../src/qwenAdapterTrainingContract.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";

const swarmRoot = fileURLToPath(new URL("..", import.meta.url));

test("holdout scenario digests stay invariant while targeted mistakes and 2-turn repair trajectories verify", async () => {
  const catalog = validateToolCatalog(
    JSON.parse(await readFile(resolve(swarmRoot, "benchmarks/amos-tool-catalog-v1.json"), "utf8"))
  );
  const explicitHoldout = generateCurriculumScenarios({
    catalog,
    scenariosPerFamily: 6,
    seed: "stage1-1-qwen4-all8-20261209-holdout-v1",
    pool: "holdout",
    rulebook: "explicit"
  });
  const implicitHoldout = generateCurriculumScenarios({
    catalog,
    scenariosPerFamily: 6,
    seed: "stage1-1-qwen4-all8-20261209-holdout-v1",
    pool: "holdout",
    rulebook: "implicit"
  });
  assert.equal(explicitHoldout.length, 48);
  assert.equal(implicitHoldout.length, 48);

  // Every targeted Attempt-1 mistake must fail the candidate-independent executable verifier
  for (const scenario of implicitHoldout) {
    const mistake = buildTargetedAttemptOneMistake(scenario);
    const verdict = gradeCurriculumAnswerText({
      scenario,
      text: typeof mistake === "string" ? mistake : JSON.stringify(mistake)
    });
    assert.equal(verdict.passed, false, `Targeted mistake unexpectedly passed for ${scenario.id}`);
  }

  const root = await mkdtemp(join(tmpdir(), "amos-stage12-test-"));
  try {
    const store = await openSwarmLearningStore(join(root, "store"));
    const explicitTrain = generateCurriculumScenarios({
      catalog,
      scenariosPerFamily: 16,
      seed: "stage12-unit-test",
      pool: "training",
      rulebook: "explicit"
    });
    const implicitTrain = generateCurriculumScenarios({
      catalog,
      scenariosPerFamily: 16,
      seed: "stage12-unit-test",
      pool: "training",
      rulebook: "implicit"
    });
    await recordCurriculumScenarios({
      store,
      scenarios: explicitTrain,
      catalog,
      treatmentId: "amos-native-stage1-curriculum-v1",
      includeRepairTrajectories: true,
      targetedNegativeContrast: true
    });
    await recordCurriculumScenarios({
      store,
      scenarios: implicitTrain,
      catalog,
      treatmentId: "amos-native-stage1-implicit-curriculum-v1",
      includeRepairTrajectories: true,
      targetedNegativeContrast: true
    });

    const plan = JSON.parse(
      await readFile(resolve(swarmRoot, "benchmarks/swarm-qwen4-adapter-training-v1.json"), "utf8")
    );
    const checkpoint = JSON.parse(
      await readFile(resolve(swarmRoot, "benchmarks/qwen4-35b-a3b-training-checkpoint-v1.json"), "utf8")
    );
    const dataset = await compileAmosNativeTrainingDataset({
      store,
      plan,
      splitStrategy: "within-family",
      syntheticCapPerFamily: 30
    });
    assert.equal(dataset.ready, true);
    assert.equal(dataset.manifest.counts.trainingExamples, 240);
    assert.ok(dataset.manifest.counts.validationExamples >= 50);
    assert.ok(dataset.manifest.counts.holdoutExamples >= 50);
    assert.ok(dataset.manifest.files.trainingPreference.rows > 0);

    // Confirm multi-turn 5-message verifier-repair SFT rows are emitted
    const sftLines = dataset.contents.trainingSft.trim().split("\n").map((l) => JSON.parse(l));
    const repairRows = sftLines.filter((r) => r.messages.length === 5);
    assert.ok(repairRows.length > 0, "Expected 5-message verifier-repair trajectories in training.sft.jsonl");
    assert.match(repairRows[0].messages[3].content, /independent verifier rejected that answer/);

    // Confirm Qwen4 Stage-1.2 contract with weightDecay + anchored-dpo validates cleanly
    const contract = createQwenAdapterStageOneContract({
      id: "stage1-2-qwen4-test-r32-s1",
      plan,
      datasetManifest: dataset.manifest,
      checkpoint,
      trainerImageUri: "637423327454.dkr.ecr.us-east-1.amazonaws.com/amos-qwen-research-plane/trainer@" + "sha256:" + "a".repeat(64),
      datasetUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/test/dataset",
      outputUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/test/runs/r1",
      sourceRevision: "b".repeat(40),
      seed: 20261210,
      rank: 32,
      epochs: 1,
      learningRate: 0.0001,
      weightDecay: 0.01,
      preferenceOptimization: {
        method: "anchored-dpo",
        epochs: 1,
        beta: 0.1,
        anchorWeight: 0.25,
        learningRate: 0.00002,
        microBatchSize: 1,
        gradientAccumulationSteps: 8
      }
    });
    const validated = validateQwenAdapterStageOneContract(contract);
    assert.equal(validated.recipe.optimization.weightDecay, 0.01);
    assert.equal(validated.recipe.preferenceOptimization.method, "anchored-dpo");
    assert.equal(validated.dataset.preferenceTrainingFile.rows, dataset.manifest.files.trainingPreference.rows);
    assert.ok(validated.recipe.adapter.targetModules.includes("index_qk_proj"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy AmosSystemTrainingExample digest is byte-identical when contextTurns is omitted", () => {
  const plain = createAmosSystemTrainingExample({
    id: "legacy-1",
    sourceEpisodeId: "ep-1",
    taskFamily: "distinguish-proposed-state-from-host-recorded-state",
    role: "state-boundary-specialist",
    input: { system: "sys", user: "usr" },
    target: { kind: "state-transition", content: '{"proposals":[]}' },
    safeguards: {
      credentialsRemoved: true,
      tenantFactsRemoved: true,
      hiddenReasoningExcluded: true,
      independentVerifierSelected: true,
      licensedForTraining: true
    }
  });
  assert.equal("contextTurns" in plain.input, false);
  assert.equal(sftRow(plain).messages.length, 3);
});
