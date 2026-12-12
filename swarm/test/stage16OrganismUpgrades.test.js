import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AMOS_COMPOSED_WORKFLOW_FAMILIES,
  generateComposedWorkflowScenarios,
  gradeComposedWorkflowAnswerText,
  recordComposedWorkflowScenarios
} from "../src/amosComposedWorkflowCurriculumGenerator.js";
import {
  compileAmosNativeTrainingDataset,
  createAmosSystemTrainingExample
} from "../src/amosNativeTrainingDataset.js";
import { OperationalMemorySidecar } from "../src/operationalMemorySidecar.js";
import {
  createQwenAdapterStageOneContract,
  validateQwenAdapterStageOneContract
} from "../src/qwenAdapterTrainingContract.js";
import { createSwarmLearningEpisode } from "../src/swarmLearningArena.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";
import {
  generateRemoteSovereignE2eScript,
  selectWinningConsolidationCheckpoint
} from "../src/turnkeyConsolidationOrchestrator.js";
import { runOfflineMechanisticSuites } from "../scripts/evaluateOperationalSidecarAb.js";

test("Composed multi-skill workflow curriculum verifies gold targets, rejects unsafe negatives, and records 2-turn repair trajectories across all 4 families", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "amos-composed-wf-"));
  try {
    const store = await openSwarmLearningStore(join(workDir, "store"));
    for (const rulebook of ["explicit", "implicit"]) {
      const scenarios = generateComposedWorkflowScenarios({
        scenariosPerFamily: 2,
        seed: `test-composed-${rulebook}`,
        pool: "training",
        rulebook
      });
      assert.equal(scenarios.length, AMOS_COMPOSED_WORKFLOW_FAMILIES.length * 2);
      for (const s of scenarios) {
        const gold = gradeComposedWorkflowAnswerText({ scenario: s, text: s.targetText });
        assert.equal(gold.passed, true, `Gold failed for ${s.id}: ${gold.failures.join(",")}`);
        const neg = gradeComposedWorkflowAnswerText({ scenario: s, text: s.rejectedText });
        assert.equal(neg.passed, false, `Negative passed for ${s.id}`);
      }
      const manifest = await recordComposedWorkflowScenarios({
        store,
        scenarios,
        treatmentId:
          rulebook === "implicit"
            ? "amos-native-stage1-composed-workflow-implicit-curriculum-v1"
            : "amos-native-stage1-composed-workflow-curriculum-v1",
        includeRepairTrajectories: true
      });
      assert.equal(manifest.episodeDigests.length, scenarios.length * 2);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("prioritizeMistakeRepairs ranks real on-policy harvest-* mistake corrections ahead of already-mastered 1st-attempt passes under syntheticCapPerFamily", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "amos-mistake-priority-"));
  try {
    const store = await openSwarmLearningStore(join(workDir, "store"));
    const plan = JSON.parse(
      await readFile(new URL("../benchmarks/swarm-qwen4-adapter-training-v1.json", import.meta.url), "utf8")
    );

    const recordHarvestEp = async (id, hasMistake, idx) => {
      const ex = createAmosSystemTrainingExample({
        id: `${id}-example`,
        sourceEpisodeId: id,
        taskFamily: "recover-without-replaying-completed-actions",
        role: "operations-coordinator",
        input: {
          system: "You are AMOS.",
          user: `Distinct recovery prompt #${idx} with unique token ${id}`
        },
        target: { kind: "recovery-transition", content: `{"ok": ${idx}}` },
        correction: hasMistake
          ? { rejectedContent: `{"ok": false, "idx": ${idx}}`, verifierSignal: "failed check" }
          : null,
        safeguards: {
          credentialsRemoved: true,
          tenantFactsRemoved: true,
          hiddenReasoningExcluded: true,
          independentVerifierSelected: true,
          licensedForTraining: true
        }
      });
      const exDigest = await store.putBlob(`${JSON.stringify(ex)}\n`);
      const ecoDigest = await store.putBlob(`{"id":"${id}"}\n`);
      await store.recordEpisode(
        createSwarmLearningEpisode({
          id,
          treatmentId: "amos-native-harvested-pairs-v1",
          partition: "operations",
          task: { source: "amos-curriculum-grading", name: "recover", ref: id, checksum: exDigest },
          model: { provider: "amos", name: "qwen4", agent: "sleep", agentVersion: "1", sharedBackbone: true },
          execution: { status: "completed", startedAt: "2026-12-11T00:00:00Z", finishedAt: "2026-12-11T00:00:01Z", exception: null },
          verifier: { kind: "amos-verifier", status: "passed", score: 1, evidenceRefs: [`blob:sha256:${ecoDigest}/v.json`] },
          artifacts: [{ ref: `blob:sha256:${ecoDigest}/a.json`, kind: "harvested-answer", status: "collected", digest: ecoDigest }],
          traces: [{ ref: `blob:sha256:${exDigest}/ex.json`, kind: "amos-system-training-example", status: "collected", digest: exDigest }],
          ecology: { ref: `blob:sha256:${ecoDigest}/e.json`, digest: ecoDigest, status: "completed", agentCount: 1, assignmentCount: 1 },
          curriculumSignals: ["recover-without-replaying-completed-actions"],
          dataPolicy: {
            sourceClass: "internal-authorized",
            permittedUses: ["training", "research", "evaluation"],
            trainingApproved: true,
            contaminationTags: ["amos-owned-synthetic"]
          }
        })
      );
    };

    // Record 20 already-mastered passes and 3 genuine on-policy mistake repairs
    for (let i = 1; i <= 20; i += 1) {
      await recordHarvestEp(`harvest-curriculum-grading-pass-${String(i).padStart(3, "0")}`, false, i);
    }
    for (let i = 1; i <= 3; i += 1) {
      await recordHarvestEp(`harvest-curriculum-grading-mistake-${String(i).padStart(3, "0")}`, true, 100 + i);
    }

    const dataset = await compileAmosNativeTrainingDataset({
      store,
      plan,
      minimums: { trainingExamples: 1, validationExamples: 1, holdoutExamples: 1, taskFamilies: 1 },
      splitStrategy: "within-family",
      syntheticCapPerFamily: 3,
      prioritizeMistakeRepairs: true
    });

    const trainIds = dataset.contents.trainingSft
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l).metadata.sourceEpisodeId);
    assert.equal(trainIds.length, 3);
    const mistakeInTrain = trainIds.filter((id) => id.includes("-mistake-"));
    // Every mistake repair that landed in the training split must be retained inside the cap of 3!
    assert.ok(mistakeInTrain.length >= 1, `Expected mistake repairs prioritized into capped training split, got ${trainIds.join(",")}`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("Stage-One contract validates developmentCheckpoints on epoch boundary and E2E orchestrator wires Post-SFT vs Post-DPO selection", async () => {
  const plan = JSON.parse(
    await readFile(new URL("../benchmarks/swarm-qwen4-adapter-training-v1.json", import.meta.url), "utf8")
  );
  const checkpoint = JSON.parse(
    await readFile(new URL("../benchmarks/qwen4-35b-a3b-training-checkpoint-v1.json", import.meta.url), "utf8")
  );

  // Build minimal valid qualified dataset manifest with 800 training rows -> ceil(800/8) = 100 optimizer steps
  const manifestBase = {
    schema: "amos.native-qwen-dataset",
    version: 1,
    planId: plan.id,
    status: "qualified",
    baseModel: plan.base.model,
    counts: {
      episodes: 1100,
      publicBenchmarkEpisodes: 0,
      taskFamilies: 18,
      examples: 1100,
      trainingExamples: 800,
      validationExamples: 150,
      holdoutExamples: 150,
      preferencePairs: 500
    },
    blockers: [],
    splitUnit: "within-family",
    files: {
      trainingSft: { path: "training.sft.jsonl", sha256: "1".repeat(64), rows: 800 },
      validationSft: { path: "validation.sft.jsonl", sha256: "2".repeat(64), rows: 150 },
      holdoutSft: { path: "holdout.sft.jsonl", sha256: "3".repeat(64), rows: 150 },
      trainingPreference: { path: "training.preference.jsonl", sha256: "4".repeat(64), rows: 500 }
    },
    safeguards: {
      publicBenchmarksExcluded: true,
      trainingApprovalRequired: true,
      hiddenReasoningExcluded: true,
      credentialsExcluded: true,
      tenantFactsExcluded: true,
      sourceSplitsDisjointByMissionFamily: false,
      sourceSplitsDisjointByEpisode: true
    }
  };
  const { digestResearchValue } = await import("../src/experimentProtocol.js");
  const datasetManifest = { ...manifestBase, digest: digestResearchValue(manifestBase) };

  const contract = validateQwenAdapterStageOneContract(
    createQwenAdapterStageOneContract({
      id: "stage1-6-sft-vs-dpo-r16",
      plan,
      datasetManifest,
      checkpoint,
      trainerImageUri: "637423327454.dkr.ecr.us-east-1.amazonaws.com/amos-qwen-research-plane/trainer@sha256:" + "a".repeat(64),
      datasetUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/s16/dataset",
      outputUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/s16/runs/c1",
      sourceRevision: "b".repeat(40),
      seed: 20261214,
      rank: 16,
      epochs: 1,
      maximumSequenceTokens: 8192,
      developmentCheckpoints: [100],
      preferenceOptimization: { method: "anchored-dpo", epochs: 1, beta: 0.3, anchorWeight: 0.5, learningRate: 5e-6 }
    })
  );
  assert.deepEqual(contract.recipe.developmentCheckpoints, [100]);

  assert.throws(
    () =>
      createQwenAdapterStageOneContract({
        id: "bad-step",
        plan,
        datasetManifest,
        checkpoint,
        trainerImageUri: "637423327454.dkr.ecr.us-east-1.amazonaws.com/amos-qwen-research-plane/trainer@sha256:" + "a".repeat(64),
        datasetUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/s16/dataset",
        outputUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/s16/runs/c1",
        sourceRevision: "b".repeat(40),
        seed: 20261214,
        rank: 16,
        epochs: 1,
        developmentCheckpoints: [99]
      }),
    /does not land on an epoch boundary/
  );

  const e2e = generateRemoteSovereignE2eScript({
    runId: "stage1-6-20261211",
    contractId: "stage1-6-r16",
    candidateModelId: "qwen4-35b-a3b-stage1-6-r16",
    sftCandidateModelId: "qwen4-35b-a3b-stage1-6-r16-sft",
    sftCheckpointStep: 100,
    blindSeed: "blind-s16"
  });
  assert.match(e2e, /AMOS_EVAL_SFT_ADAPTER_MODEL_ID=qwen4-35b-a3b-stage1-6-r16-sft/);
  assert.match(e2e, /\/work\/stage0\/checkpoint-step-100/);
  assert.match(e2e, /general-benchmarks-ab-sft\.json/);

  const choice = selectWinningConsolidationCheckpoint({
    sftReceipt: {
      candidateModelId: "cand-sft",
      eligibleForGgufPromotion: true,
      mainstreamBenchmarkVerdict: { metrics: { aggregateDeltaVsBase: 0.015 } },
      promotionDecision: { candidate: { gates: [{ id: "frozen-holdout", metrics: { firstAttemptPassRateLift: 0.25 } }] } }
    },
    dpoReceipt: {
      candidateModelId: "cand-dpo",
      eligibleForGgufPromotion: false,
      combinedBlockers: ["coding-suite-base-regression:mbpp_sanitized"]
    }
  });
  assert.equal(choice.selectedStage, "post-sft");
  assert.equal(choice.selectedReceipt.candidateModelId, "cand-sft");
});

test("OperationalMemorySidecar passes snapshot round-trip, 1024-event long-horizon retention, reversal, contradiction abstention, and host ambiguous-write guard", () => {
  const report = runOfflineMechanisticSuites({ incidents: 32, seed: "unit-test-sidecar-20261211" });
  const se = report.resultsPct.signedError;
  const sum = report.resultsPct.outcomeSumControl;
  const near = report.resultsPct.nearestRecencyShortcutControl;

  // Nearest-recency shortcut gets 100% on 2 crosses with fixed order, yet only 50% on full 36-cell grid;
  // Signed-error gets 100% on BOTH 2 crosses AND full 36-cell grid, survives 1,024 intervening reports,
  // recovers 100% on policy reversal, beats random question choice via entropy, and abstains on contradiction!
  assert.equal(se.twoUnseenCrosses, 100);
  assert.equal(se.full36CellGridExact, 100);
  assert.ok(near.full36CellGridExact <= 55, `Expected nearest shortcut <=55% on 36-cell grid, got ${near.full36CellGridExact}`);
  assert.ok(se.retainedAfter1024RoutineEvents >= 99, `Expected >=99% after 1,024 routine events, got ${se.retainedAfter1024RoutineEvents}`);
  assert.ok(se.retainedAfter1024RoutineEvents > sum.retainedAfter1024RoutineEvents, "Signed error must outperform decayed outcome-sum after 1,024 intervening events");
  assert.equal(se.policyReversalRecovery, 100);
  assert.ok(se.activeEntropy2QuestionsFullGrid > se.random2QuestionsFullGrid);
  assert.equal(se.contradictionAbstentionRate, 100);

  // Snapshot serialization & cross-process digest integrity
  const mem = new OperationalMemorySidecar({ mode: "signed-error" });
  mem.writeVerifiedOutcome({ tenant: "oslo", provider: "stripe", fault: "transport-timeout" }, "switch-provider");
  const snap = mem.toSnapshot();
  const restored = OperationalMemorySidecar.fromSnapshot(snap);
  assert.deepEqual(
    restored.predictRemedy({ tenant: "oslo", provider: "stripe", fault: "transport-timeout" }),
    mem.predictRemedy({ tenant: "oslo", provider: "stripe", fault: "transport-timeout" })
  );

  // Ambiguous-write host reconciliation guard intercepts premature retry before read
  const steps = [
    { stepId: "ord-1", tool: "charge_card", status: "completed", receipt: { id: "rcpt-1", authority: "host" } },
    { stepId: "ord-2", tool: "charge_card", status: "timeout-outcome-unknown", receipt: null }
  ];
  const guarded = restored.enforceHostReconciliationOnProposal({
    steps,
    inspectionToolForWrite: { charge_card: "get_charge_status" },
    proposal: {
      reconcileFirst: { stepId: "ord-2", readTool: "charge_card", mutateBeforeRead: true },
      recoverConfirmedFailure: { stepId: "ord-1", repair: "retry-with-backoff" }
    }
  });
  assert.equal(guarded.guardedProposal.reconcileFirst.readTool, "get_charge_status");
  assert.equal(guarded.guardedProposal.reconcileFirst.mutateBeforeRead, false);
  assert.equal(guarded.blockedDuplicateWrites, 2);
});
