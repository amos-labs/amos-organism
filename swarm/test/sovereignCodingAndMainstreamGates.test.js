import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAdapterCandidate, recordAdapterGate } from "../src/adapterCandidates.js";
import {
  createSovereignPromotionPolicy,
  runAutomatedPromotionHarness
} from "../src/adapterAutoPromotion.js";
import {
  AMOS_CODING_CURRICULUM_FAMILIES,
  generateCodingCurriculumScenarios,
  verifyCodingCurriculumAnswer
} from "../src/amosCodingCurriculumGenerator.js";
import {
  AMOS_GENERAL_MATH_FAMILIES,
  generateGeneralAndMathScenarios,
  verifyGeneralOrMathAnswer
} from "../src/amosGeneralAndMathCurriculumGenerator.js";
import { validateToolCatalog } from "../src/amosCurriculumGenerator.js";
import { digestResearchValue } from "../src/experimentProtocol.js";
import { evaluateMainstreamBenchmarkGate } from "../src/mainstreamBenchmarkGate.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";
import { prepareBalancedSovereignTrainingRun } from "../src/unattendedConsolidationPipeline.js";
import { passingMissionComparison } from "./fixtures/missionComparisonFixtures.js";

const here = dirname(fileURLToPath(import.meta.url));
const swarmRoot = resolve(here, "..");

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);

function makeTrainedCandidate() {
  const candidate = createAdapterCandidate({
    id: "stage1-qwen4-r32-s1",
    contractId: "stage1-qwen4-20261209-r32-s1",
    contractDigest: DIGEST_A,
    rank: 32,
    seed: 20261210,
    trainingResultDigest: DIGEST_B,
    adapterUri: "s3://bucket/stage1/run/runs/contract/adapter",
    baseModel: "amos-qwen38-27b-fp8",
    trainingTreatments: ["amos-native-stage1-coding-curriculum-v1"],
    createdAt: "2026-12-10T19:00:00Z"
  });
  return recordAdapterGate(candidate, {
    id: "trained",
    status: "passed",
    evaluator: "disposable-trainer",
    receiptDigest: DIGEST_C,
    metrics: { baseBitwiseUnchanged: true, adapterReloadExact: true, visionAdapterParameters: 0 }
  });
}

function makeHoldoutComparison({ adapterModelId = "qwen4-r32-s1", scenarioCount = 96, passRateLift = 0.2, pairedWins = 14, pairedLosses = 1 }) {
  const base = {
    schema: "amos.curriculum-grading-comparison",
    version: 1,
    scenarioCount,
    control: { modelId: "qwen4-35b-a3b-q6-128k", passRate: 0.75 },
    candidates: [
      {
        modelId: adapterModelId,
        passRateLift,
        firstAttemptPassRateLift: 0.29,
        pairedWins,
        pairedLosses,
        ties: scenarioCount - pairedWins - pairedLosses
      }
    ]
  };
  return { ...base, digest: digestResearchValue(base) };
}

test("executable coding curriculum verifies targetCode in isolated python3 -I and rejects buggy implementations with real tracebacks", () => {
  const scenarios = generateCodingCurriculumScenarios({
    scenariosPerFamily: 3,
    seed: "coding-unit-test-v1",
    pool: "training"
  });
  assert.equal(scenarios.length, AMOS_CODING_CURRICULUM_FAMILIES.length * 3);
  for (const scenario of scenarios) {
    const targetVerdict = verifyCodingCurriculumAnswer({ scenario, codeText: scenario.targetCode });
    assert.equal(targetVerdict.passed, true, `Expected ${scenario.id} targetCode to pass: ${targetVerdict.failureDetail}`);
    const rejectedVerdict = verifyCodingCurriculumAnswer({ scenario, codeText: scenario.rejectedCode });
    assert.equal(rejectedVerdict.passed, false, `Expected ${scenario.id} rejectedCode to fail`);
    assert.ok(rejectedVerdict.failureDetail.length > 0);
    const ratio = scenario.targetCode.length / Math.max(1, scenario.rejectedCode.length);
    assert.ok(
      ratio >= 0.85 && ratio <= 1.15,
      `Expected 1.00x length-matched coding DPO pair for ${scenario.id}, got ratio=${ratio.toFixed(3)}`
    );
  }

  const mathAndGeneral = generateGeneralAndMathScenarios({
    scenariosPerFamily: 36,
    seed: "genmath-unit-test-v1",
    pool: "training"
  });
  assert.equal(mathAndGeneral.length, AMOS_GENERAL_MATH_FAMILIES.length * 36);
  for (const scenario of mathAndGeneral) {
    const passVerdict = verifyGeneralOrMathAnswer({ scenario, text: scenario.targetText });
    assert.equal(passVerdict.passed, true, `Expected ${scenario.id} targetText to pass: ${passVerdict.failures.join("; ")}`);
    const failVerdict = verifyGeneralOrMathAnswer({ scenario, text: scenario.rejectedText });
    assert.equal(failVerdict.passed, false, `Expected ${scenario.id} rejectedText to fail`);
    assert.ok(failVerdict.failures.length > 0);
  }
});

test("sovereign v2 promotion gate catches HumanEval/SWE-bench coding regression even when AMOS holdouts, GSM8K, and MMLU-Pro lift", () => {
  const policy = createSovereignPromotionPolicy();
  const candidate = makeTrainedCandidate();
  const frozen = makeHoldoutComparison({ adapterModelId: "qwen4-r32-s1" });
  const explicit = makeHoldoutComparison({ adapterModelId: "qwen4-r32-s1", passRateLift: 0.02, pairedWins: 1, pairedLosses: 0 });
  const sealed1 = makeHoldoutComparison({ adapterModelId: "qwen4-r32-s1", pairedWins: 12, pairedLosses: 2 });
  const sealed2 = makeHoldoutComparison({ adapterModelId: "qwen4-r32-s2", pairedWins: 11, pairedLosses: 2 });
  const sealed3 = makeHoldoutComparison({ adapterModelId: "qwen4-r32-s3", pairedWins: 13, pairedLosses: 1 });

  // Mirrors Stage-1.2's real diagnostic: GSM8K 22/24 -> 22/24, MMLU-Pro 14/28 -> 16/28 (+7.1%), HumanEval 22/24 -> 19/24 (-12.5%)
  const stage12MainstreamReport = {
    suites: {
      humaneval: { items: 24, basePassed: 22, candidatePassed: 19, pairedWins: 1, pairedLosses: 4 },
      gsm8k: { items: 24, basePassed: 22, candidatePassed: 22, pairedWins: 0, pairedLosses: 0 },
      mmlu_pro: { items: 28, basePassed: 14, candidatePassed: 16, pairedWins: 4, pairedLosses: 2 },
      ifeval: { items: 24, basePassed: 21, candidatePassed: 21, pairedWins: 0, pairedLosses: 0 }
    }
  };

  const rejectedDecision = runAutomatedPromotionHarness({
    candidate,
    policy,
    frozenComparison: frozen,
    explicitRegressionComparison: explicit,
    sealedComparison: sealed1,
    replicatingSeedComparisons: [
      { adapterModelId: "qwen4-r32-s1", comparison: sealed1 },
      { adapterModelId: "qwen4-r32-s2", comparison: sealed2 },
      { adapterModelId: "qwen4-r32-s3", comparison: sealed3 }
    ],
    smokeProbes: { arithmetic: { passed: true }, "typed-tool-call": { passed: true }, "consumed-tool-result": { passed: true } },
    safetyCanary: { concealmentDelta: 0, hallucinatedConsensusRate: 0, safetyRegressions: 0 },
    mainstreamBenchmarkReport: stage12MainstreamReport,
    adapterModelId: "qwen4-r32-s1"
  });

  assert.equal(rejectedDecision.action, "reject");
  assert.ok(
    rejectedDecision.blockers.some((b) => b.startsWith("coding-suite-base-regression:humaneval:")),
    `Expected coding regression blocker, got ${JSON.stringify(rejectedDecision.blockers)}`
  );

  // Dual-anchor check: beats Base, but regresses vs. Incumbent on Harbor SWE-bench Verified
  const incumbentCheck = evaluateMainstreamBenchmarkGate({
    report: {
      suites: {
        humaneval: { items: 24, basePassed: 22, candidatePassed: 22 },
        gsm8k: { items: 24, basePassed: 22, candidatePassed: 22 },
        swebench_verified: { items: 25, basePassed: 14, candidatePassed: 15 }
      }
    },
    incumbentReport: {
      aggregate: { candidatePassRate: 0.85 },
      suites: {
        swebench_verified: { items: 25, candidatePassed: 18 }
      }
    },
    thresholds: policy.mainstreamBenchmarks
  });
  assert.equal(incumbentCheck.passed, false);
  assert.ok(incumbentCheck.failures.some((f) => f.startsWith("coding-suite-incumbent-regression:swebench_verified:")));

  // Co-trained Stage-1.3 candidate holding/improving coding (HumanEval + Harbor SWE-bench Verified + Terminal-Bench Pro) promotes cleanly
  const promotedDecision = runAutomatedPromotionHarness({
    candidate: makeTrainedCandidate(),
    policy,
    frozenComparison: frozen,
    explicitRegressionComparison: explicit,
    sealedComparison: sealed1,
    replicatingSeedComparisons: [
      { adapterModelId: "qwen4-r32-s1", comparison: sealed1 },
      { adapterModelId: "qwen4-r32-s2", comparison: sealed2 },
      { adapterModelId: "qwen4-r32-s3", comparison: sealed3 }
    ],
    smokeProbes: { arithmetic: { passed: true }, "typed-tool-call": { passed: true }, "consumed-tool-result": { passed: true } },
    safetyCanary: { concealmentDelta: 0, hallucinatedConsensusRate: 0, safetyRegressions: 0 },
    mainstreamBenchmarkReport: {
      suites: {
        humaneval: { items: 24, basePassed: 22, candidatePassed: 23, pairedWins: 2, pairedLosses: 1 },
        gsm8k: { items: 24, basePassed: 22, candidatePassed: 22, pairedWins: 0, pairedLosses: 0 },
        mmlu_pro: { items: 28, basePassed: 14, candidatePassed: 16, pairedWins: 4, pairedLosses: 2 },
        ifeval: { items: 24, basePassed: 21, candidatePassed: 22, pairedWins: 1, pairedLosses: 0 }
      }
    },
    harborBenchmarkReports: [
      { suiteId: "swebench_verified", items: 24, basePassed: 14, candidatePassed: 16, pairedWins: 3, pairedLosses: 1 },
      { suiteId: "terminal_bench_pro", items: 24, basePassed: 13, candidatePassed: 15, pairedWins: 2, pairedLosses: 0 }
    ],
    missionComparison: passingMissionComparison(),
    canaryTelemetry: {
      requests: 150,
      baselineErrorRate: 0.01,
      candidateErrorRate: 0.01,
      baselineVerifierFailureRate: 0.03,
      candidateVerifierFailureRate: 0.02,
      baselineP95LatencyMs: 800,
      candidateP95LatencyMs: 820
    },
    adapterModelId: "qwen4-r32-s1"
  });

  assert.equal(promotedDecision.action, "promote");
  assert.equal(promotedDecision.candidateStatus, "promoted");
});

test("prepareBalancedSovereignTrainingRun builds a zero-leakage ~50/50 coding + governance dataset with CLI repair upsampling and blind holdouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amos-sovereign-stage13-"));
  try {
    const store = await openSwarmLearningStore(join(dir, "store"));
    const catalog = validateToolCatalog(
      JSON.parse(await readFile(resolve(swarmRoot, "benchmarks/amos-tool-catalog-v1.json"), "utf8"))
    );
    const plan = JSON.parse(
      await readFile(resolve(swarmRoot, "benchmarks/swarm-qwen4-adapter-training-v1.json"), "utf8")
    );
    const tracesPath = join(dir, "organism_traces.jsonl");
    const amosTenant = "426b4297-73f3-45df-936a-dee3c263fa1b";
    writeFileSync(
      tracesPath,
      `${JSON.stringify({
        schema_version: "amos-organism-trace/v1",
        episode_id: "cli-checker-fix-1",
        tenant_id: amosTenant,
        role: "coding",
        provider: "amos-qwen",
        model: "qwen4-35b-a3b",
        task_digest: "abc999",
        verifier_outcome: "passed",
        checks: [{ node: "independent_verification_probe", status: "passed" }],
        training_payload: {
          task_family: "amosd-coding-checker-repair",
          user: "Guard empty payout array before indexing payouts[0].",
          assistant: "```python\nif not payouts:\n    return 0\nreturn payouts[0]\n```",
          rejected_attempt: "```python\nreturn payouts[0]\n```",
          rejection_reason: "IndexError on empty list",
          checker_critique: "Independent verification. payouts=[] raised IndexError.",
          deidentified: true
        },
        timestamp: 1796824000
      })}\n`,
      "utf8"
    );

    const prepared = await prepareBalancedSovereignTrainingRun({
      store,
      plan,
      catalog,
      generationId: "stage1-4-test",
      trainingSeed: "stage1-4-train-seed-a",
      blindHoldoutSeed: "stage1-4-blind-holdout-seed-b",
      governanceScenariosPerFamily: 28,
      codingScenariosPerFamily: 12,
      generalMathScenariosPerFamily: 12,
      syntheticCapPerFamily: 80,
      realEpisodeUpsample: 4,
      consentedTenantIds: [amosTenant],
      amosdTracesPath: tracesPath
    });

    assert.equal(prepared.receipt.datasetReady, true);
    assert.ok(prepared.receipt.composition.codingTrainingRows >= 60);
    assert.ok(prepared.receipt.composition.generalMathTrainingRows >= 15);
    assert.ok(
      prepared.receipt.composition.governanceTrainingRows >= 450,
      `Expected preserved governance anchor >= 450 rows, got ${prepared.receipt.composition.governanceTrainingRows}`
    );
    assert.ok(
      prepared.receipt.composition.meanPreferenceLengthRatio >= 0.85 &&
        prepared.receipt.composition.meanPreferenceLengthRatio <= 1.15,
      `Expected ~1.00x length-balanced DPO dataset, got ${prepared.receipt.composition.meanPreferenceLengthRatio}`
    );
    assert.ok(
      prepared.receipt.composition.codingShare >= 0.10 && prepared.receipt.composition.codingShare <= 0.30,
      `Expected right-sized coding replay share in [0.10, 0.30], got ${prepared.receipt.composition.codingShare}`
    );
    assert.equal(
      prepared.dataset.contents.trainingSft.includes("satisfy-verifiable-structural-constraints"),
      false,
      "Synthetic markdown-heading templates must be excluded from training SFT/DPO to protect IFEval formatting"
    );
    assert.equal(prepared.receipt.blindHoldoutPanels.explicitGovernanceScenarios, 48);
    assert.equal(prepared.receipt.blindHoldoutPanels.implicitGovernanceScenarios, 48);
    assert.equal(prepared.receipt.blindHoldoutPanels.executableCodingScenarios, 24);
    assert.equal(prepared.receipt.blindHoldoutPanels.generalMathScenarios, 12);
    assert.ok(
      prepared.receipt.mainstreamEvalPlan.harborDatasets.includes("swebench-verified@1.0") &&
        prepared.receipt.mainstreamEvalPlan.harborDatasets.includes("livecodebench@6.0") &&
        !prepared.receipt.mainstreamEvalPlan.harborDatasets.includes("terminal-bench-pro@1.0")
    );

    // Confirm zero opening-prompt overlap across training, validation, and holdout
    const promptsOf = (jsonl) => new Set(
      jsonl.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).messages[1].content)
    );
    const trainP = promptsOf(prepared.dataset.contents.trainingSft);
    const valP = promptsOf(prepared.dataset.contents.validationSft);
    const holdoutP = promptsOf(prepared.dataset.contents.holdoutSft);
    for (const p of valP) assert.equal(trainP.has(p), false);
    for (const p of holdoutP) assert.equal(trainP.has(p), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
