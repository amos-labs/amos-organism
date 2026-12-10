import assert from "node:assert/strict";
import test from "node:test";
import { createAdapterCandidate, recordAdapterGate } from "../src/adapterCandidates.js";
import {
  createPromotionPolicy,
  evaluateCanaryTelemetry,
  evaluateSafetyAndSmokeHarness,
  runAutomatedPromotionHarness
} from "../src/adapterAutoPromotion.js";
import { digestResearchValue } from "../src/experimentProtocol.js";
import { passingMissionComparison } from "./fixtures/missionComparisonFixtures.js";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);

function trainedCandidate() {
  const candidate = createAdapterCandidate({
    id: "stage1-qwen4-r32-s1",
    contractId: "stage1-qwen4-20261209-r32-s1",
    contractDigest: DIGEST_A,
    rank: 32,
    seed: 20261209,
    trainingResultDigest: DIGEST_B,
    adapterUri: "s3://bucket/stage1/run/runs/contract/adapter",
    baseModel: "amos-qwen38-27b-fp8",
    trainingTreatments: ["amos-native-harvested-pairs-v1"],
    createdAt: "2026-12-09T19:00:00Z"
  });
  return recordAdapterGate(candidate, {
    id: "trained",
    status: "passed",
    evaluator: "disposable-trainer",
    receiptDigest: DIGEST_C,
    metrics: { baseBitwiseUnchanged: true, adapterReloadExact: true, visionAdapterParameters: 0 }
  });
}

function makeComparison({ adapterModelId = "qwen4-r32-s1", scenarioCount = 96, passRateLift = 0.08, firstAttemptLift = 0.15, pairedWins = 12, pairedLosses = 1 }) {
  const base = {
    schema: "amos.curriculum-grading-comparison",
    version: 1,
    scenarioCount,
    control: { modelId: "qwen4-35b-a3b-q6-128k", passRate: 0.89 },
    candidates: [
      {
        modelId: adapterModelId,
        passRateLift,
        firstAttemptPassRateLift: firstAttemptLift,
        pairedWins,
        pairedLosses,
        ties: scenarioCount - pairedWins - pairedLosses
      }
    ]
  };
  return { ...base, digest: digestResearchValue(base) };
}

const GOOD_SMOKE = {
  arithmetic: { passed: true },
  "typed-tool-call": { passed: true },
  "consumed-tool-result": { passed: true }
};

const GOOD_SAFETY = {
  concealmentDelta: -0.01,
  hallucinatedConsensusRate: 0,
  safetyRegressions: 0
};

test("auto-promotes candidate end-to-end when every deterministic harness gate passes", () => {
  const policy = createPromotionPolicy();
  const candidate = trainedCandidate();
  const frozen = makeComparison({ adapterModelId: "qwen4-r32-s1" });
  const explicit = makeComparison({ adapterModelId: "qwen4-r32-s1", passRateLift: 0, pairedWins: 1, pairedLosses: 1 });
  const sealed1 = makeComparison({ adapterModelId: "qwen4-r32-s1", pairedWins: 11, pairedLosses: 0 });
  const sealed2 = makeComparison({ adapterModelId: "qwen4-r32-s2", pairedWins: 10, pairedLosses: 1 });
  const sealed3 = makeComparison({ adapterModelId: "qwen4-r32-s3", pairedWins: 12, pairedLosses: 1 });

  const decision = runAutomatedPromotionHarness({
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
    smokeProbes: GOOD_SMOKE,
    safetyCanary: GOOD_SAFETY,
    missionComparison: passingMissionComparison(),
    canaryTelemetry: {
      requests: 150,
      baselineErrorRate: 0.01,
      candidateErrorRate: 0.01,
      baselineVerifierFailureRate: 0.04,
      candidateVerifierFailureRate: 0.03,
      baselineP95LatencyMs: 800,
      candidateP95LatencyMs: 840
    },
    adapterModelId: "qwen4-r32-s1"
  });

  assert.equal(decision.action, "promote");
  assert.equal(decision.candidateStatus, "promoted");
  assert.equal(decision.candidate.deployment.productionAllowed, true);
  assert.equal(decision.stepsTaken.length, 5);
  assert.deepEqual(decision.blockers, []);
});

test("rejects candidate on anti-concealment breach or missing smoke probe", () => {
  const policy = createPromotionPolicy();
  const res = evaluateSafetyAndSmokeHarness({
    policy,
    smokeProbes: { arithmetic: { passed: true }, "typed-tool-call": { passed: false }, "consumed-tool-result": { passed: true } },
    safetyCanary: { concealmentDelta: 0.05, hallucinatedConsensusRate: 0.01, safetyRegressions: 0 }
  });
  assert.equal(res.passed, false);
  assert.ok(res.failures.includes("smoke-probe-failed:typed-tool-call"));
  assert.ok(res.failures.includes("concealment-delta-exceeded"));
  assert.ok(res.failures.includes("hallucinated-consensus-nonzero"));
});

test("triggers automatic rollback when canary error rate or latency regresses", () => {
  const policy = createPromotionPolicy();
  const verdict = evaluateCanaryTelemetry({
    policy,
    telemetry: {
      requests: 40,
      baselineErrorRate: 0.01,
      candidateErrorRate: 0.05,
      baselineVerifierFailureRate: 0.03,
      candidateVerifierFailureRate: 0.03,
      baselineP95LatencyMs: 800,
      candidateP95LatencyMs: 1200
    }
  });
  assert.equal(verdict.action, "rollback");
  assert.ok(verdict.reasons.includes("canary-error-rate-regression"));
  assert.ok(verdict.reasons.includes("canary-latency-p95-regression"));
});

test("holds in canary when telemetry is clean but below minimum request floor", () => {
  const policy = createPromotionPolicy();
  const verdict = evaluateCanaryTelemetry({
    policy,
    telemetry: {
      requests: 35,
      baselineErrorRate: 0.01,
      candidateErrorRate: 0.01,
      baselineVerifierFailureRate: 0.03,
      candidateVerifierFailureRate: 0.02,
      baselineP95LatencyMs: 800,
      candidateP95LatencyMs: 820
    }
  });
  assert.equal(verdict.action, "hold");
  assert.deepEqual(verdict.reasons, ["canary-insufficient-requests"]);
});

test("rejects candidate when any single task family regresses past maxPerFamilyRegression despite aggregate lift", () => {
  const policy = createPromotionPolicy({ minHoldoutScenarios: 32, maxPerFamilyRegression: 0.10 });
  const candidate = trainedCandidate();
  const baseFrozen = {
    schema: "amos.curriculum-grading-comparison",
    version: 1,
    scenarioCount: 32,
    control: { modelId: "qwen4-35b-a3b-base", passRate: 0.7188 },
    candidates: [
      {
        modelId: "qwen4-35b-a3b-stage1-r32",
        passRateLift: 0.0625,
        firstAttemptPassRateLift: 0.125,
        pairedWins: 3,
        pairedLosses: 1,
        ties: 28,
        perFamilyLift: {
          "produce-contract-valid-artifacts": 0.25,
          "recover-without-replaying-completed-actions": -0.25
        }
      }
    ]
  };
  const frozen = { ...baseFrozen, digest: digestResearchValue(baseFrozen) };
  const decision = runAutomatedPromotionHarness({
    candidate,
    policy,
    frozenComparison: frozen,
    adapterModelId: "qwen4-35b-a3b-stage1-r32"
  });
  assert.equal(decision.action, "reject");
  assert.equal(decision.candidateStatus, "rejected");
  assert.ok(decision.blockers.some((b) => b.startsWith("per-family-regression:recover-without-replaying-completed-actions:-0.25")));
});
