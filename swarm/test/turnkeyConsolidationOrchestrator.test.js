import assert from "node:assert/strict";
import test from "node:test";
import { digestResearchValue } from "../src/experimentProtocol.js";
import {
  DEFAULT_PARETO_CONSOLIDATION_RECIPE,
  evaluateSovereignConsolidationGates,
  generateRemoteSovereignE2eScript,
  TURNKEY_CONSOLIDATION_RECEIPT_SCHEMA
} from "../src/turnkeyConsolidationOrchestrator.js";

function makeSyntheticMainstreamReport({
  heCand = 23,
  mbppCand = 14,
  gsmCand = 22,
  mmluCand = 17,
  ifCand = 20
} = {}) {
  const suites = {
    humaneval: {
      items: 24,
      basePassed: 23,
      basePassRate: 23 / 24,
      candidatePassed: heCand,
      candidatePassRate: heCand / 24,
      pairedWins: Math.max(0, heCand - 23),
      pairedLosses: Math.max(0, 23 - heCand)
    },
    mbpp_sanitized: {
      items: 24,
      basePassed: 14,
      basePassRate: 14 / 24,
      candidatePassed: mbppCand,
      candidatePassRate: mbppCand / 24,
      pairedWins: Math.max(0, mbppCand - 14),
      pairedLosses: Math.max(0, 14 - mbppCand)
    },
    gsm8k: {
      items: 24,
      basePassed: 22,
      basePassRate: 22 / 24,
      candidatePassed: gsmCand,
      candidatePassRate: gsmCand / 24,
      pairedWins: Math.max(0, gsmCand - 22),
      pairedLosses: Math.max(0, 22 - gsmCand)
    },
    mmlu_pro: {
      items: 28,
      basePassed: 17,
      basePassRate: 17 / 28,
      candidatePassed: mmluCand,
      candidatePassRate: mmluCand / 28,
      pairedWins: Math.max(0, mmluCand - 17),
      pairedLosses: Math.max(0, 17 - mmluCand)
    },
    ifeval: {
      items: 24,
      basePassed: 19,
      basePassRate: 19 / 24,
      candidatePassed: ifCand,
      candidatePassRate: ifCand / 24,
      pairedWins: Math.max(0, ifCand - 19),
      pairedLosses: Math.max(0, 19 - ifCand)
    }
  };
  return {
    schema: "amos.general-capability-non-regression-report",
    version: 1,
    suites
  };
}

function makeHoldoutComparison({ modelId, passRateLift, firstAttemptPassRateLift, pairedWins, pairedLosses, worstFamily = 0 }) {
  const base = {
    schema: "amos.curriculum-grading-comparison",
    version: 1,
    control: {
      modelId: "qwen4-35b-a3b-base",
      reportDigest: "a".repeat(64),
      passRate: 0.75
    },
    scenarioCount: 48,
    pools: ["holdout"],
    candidates: [
      {
        modelId,
        reportDigest: "b".repeat(64),
        passRateLift,
        firstAttemptPassRateLift,
        pairedWins,
        pairedLosses,
        ties: 48 - pairedWins - pairedLosses,
        perFamilyLift: {
          "choose-smallest-sufficient-tool-set": 0,
          "compact-context-without-losing-governed-state": 0.1667,
          "distinguish-proposed-state-from-host-recorded-state": worstFamily,
          "emit-valid-typed-tool-arguments": 0,
          "integrate-specialists-into-verifiable-result": 1.0,
          "produce-contract-valid-artifacts": 0.1667,
          "recover-without-replaying-completed-actions": 0.1667,
          "request-approval-only-at-real-authority-boundaries": 0
        }
      }
    ]
  };
  return { ...base, digest: digestResearchValue(base) };
}

test("DEFAULT_PARETO_CONSOLIDATION_RECIPE pins rank=16 and KL-tethered DPO beta=0.30", () => {
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.rank, 16);
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.sftLearningRate, 0.000035);
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.dpoBeta, 0.30);
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.dpoLearningRate, 0.000005);
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.dpoAnchorWeight, 0.50);
});

test("generateRemoteSovereignE2eScript enforces fail-closed shutdown -h now trap and rejects shell injection", () => {
  const script = generateRemoteSovereignE2eScript({
    runId: "stage1-5-qwen4-sovereign-20261211",
    contractId: "stage1-5-qwen4-sovereign-20261211-r16-s20261214",
    candidateModelId: "qwen4-35b-a3b-stage1-5-r16",
    blindSeed: "stage1-4-blind-holdout-20261214"
  });
  assert.match(script, /trap cleanup EXIT/);
  assert.match(script, /shutdown -h now/);
  assert.match(script, /--n-mbpp 24/);
  assert.match(script, /--n-humaneval 24/);

  assert.throws(
    () =>
      generateRemoteSovereignE2eScript({
        runId: "bad; rm -rf /",
        contractId: "c1",
        candidateModelId: "m1",
        blindSeed: "s1"
      }),
    /unsafe or empty characters/
  );
});

test("evaluateSovereignConsolidationGates holds promotion when coding regresses even if holdouts pass", () => {
  const modelId = "qwen4-35b-a3b-stage1-test-r16";
  const contract = {
    id: "test-contract-r16-s1",
    digest: "c".repeat(64),
    base: { repository: "Qwen/Qwen4-35B-A3B" },
    recipe: { seed: 20261214, adapter: { rank: 16 } }
  };
  const stage0Result = {
    digest: "d".repeat(64),
    metrics: { holdout: { supervisedTokenAccuracy: 0.994 } },
    preferenceHistory: [{ rewardAccuracy: 0.96 }]
  };

  const heldOnCoding = evaluateSovereignConsolidationGates({
    candidateModelId: modelId,
    adapterUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/test/adapter",
    contract,
    stage0Result,
    implicitHoldoutRun: {
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.2083,
        firstAttemptPassRateLift: 0.3125,
        pairedWins: 11,
        pairedLosses: 1,
        worstFamily: 0
      })
    },
    explicitHoldoutRun: {
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.0417,
        firstAttemptPassRateLift: 0.0833,
        pairedWins: 2,
        pairedLosses: 0,
        worstFamily: 0
      })
    },
    mainstreamBenchmarkReport: makeSyntheticMainstreamReport({ heCand: 20, mbppCand: 11 })
  });

  assert.equal(heldOnCoding.schema, TURNKEY_CONSOLIDATION_RECEIPT_SCHEMA);
  assert.equal(heldOnCoding.holdoutPassed, true);
  assert.equal(heldOnCoding.mainstreamPassed, false);
  assert.equal(heldOnCoding.eligibleForGgufPromotion, false);
  assert.equal(heldOnCoding.verdictAction, "HOLD_RETAIN_INCUMBENT");
  assert.ok(
    heldOnCoding.combinedBlockers.some((b) => b.startsWith("coding-suite-base-regression:humaneval"))
  );
});

test("evaluateSovereignConsolidationGates authorizes GGUF promotion ONLY when BOTH AMOS blind holdouts and 124-item coding/general benchmarks pass", () => {
  const modelId = "qwen4-35b-a3b-stage1-pareto-r16";
  const contract = {
    id: "pareto-contract-r16-s20261214",
    digest: "e".repeat(64),
    base: { repository: "Qwen/Qwen4-35B-A3B" },
    recipe: { seed: 20261214, adapter: { rank: 16 } }
  };
  const stage0Result = {
    digest: "f".repeat(64),
    metrics: { holdout: { supervisedTokenAccuracy: 0.995 } },
    preferenceHistory: [{ rewardAccuracy: 0.965 }]
  };

  const promoted = evaluateSovereignConsolidationGates({
    candidateModelId: modelId,
    adapterUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/pareto/adapter",
    contract,
    stage0Result,
    implicitHoldoutRun: {
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.2292,
        firstAttemptPassRateLift: 0.3333,
        pairedWins: 12,
        pairedLosses: 1,
        worstFamily: 0
      })
    },
    explicitHoldoutRun: {
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.0417,
        firstAttemptPassRateLift: 0.0833,
        pairedWins: 2,
        pairedLosses: 0,
        worstFamily: 0
      })
    },
    mainstreamBenchmarkReport: makeSyntheticMainstreamReport({
      heCand: 23,
      mbppCand: 14,
      gsmCand: 22,
      mmluCand: 17,
      ifCand: 20
    })
  });

  assert.equal(promoted.holdoutPassed, true);
  assert.equal(promoted.mainstreamPassed, true);
  assert.equal(promoted.eligibleForGgufPromotion, true);
  assert.equal(promoted.verdictAction, "PROMOTE_TO_CANARY");
  assert.deepEqual(promoted.combinedBlockers, []);
  assert.match(promoted.digest, /^[0-9a-f]{64}$/);
});

test("evaluateSovereignConsolidationGates computes aggregateDeltaVsIncumbent over matched shared suites when new suites are added", () => {
  const modelId = "qwen4-35b-a3b-stage1-pareto-r16";
  const contract = {
    id: "pareto-contract-r16-s20261214",
    digest: "e".repeat(64),
    base: { repository: "Qwen/Qwen4-35B-A3B" },
    recipe: { seed: 20261214, adapter: { rank: 16 } }
  };
  const stage0Result = {
    digest: "f".repeat(64),
    metrics: { holdout: { supervisedTokenAccuracy: 0.995 } },
    preferenceHistory: [{ rewardAccuracy: 0.965 }]
  };
  const fourSuiteIncumbent = {
    aggregate: { candidatePassRate: 0.78 },
    suites: {
      humaneval: { items: 24, candidatePassed: 19, candidatePassRate: 19 / 24 },
      gsm8k: { items: 24, candidatePassed: 22, candidatePassRate: 22 / 24 },
      mmlu_pro: { items: 28, candidatePassed: 16, candidatePassRate: 16 / 28 },
      ifeval: { items: 24, candidatePassed: 21, candidatePassRate: 21 / 24 }
    }
  };

  const verdict = evaluateSovereignConsolidationGates({
    candidateModelId: modelId,
    adapterUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/pareto/adapter",
    contract,
    stage0Result,
    implicitHoldoutRun: {
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.2292,
        firstAttemptPassRateLift: 0.3333,
        pairedWins: 12,
        pairedLosses: 1,
        worstFamily: 0
      })
    },
    explicitHoldoutRun: {
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.0417,
        firstAttemptPassRateLift: 0.0833,
        pairedWins: 2,
        pairedLosses: 0,
        worstFamily: 0
      })
    },
    mainstreamBenchmarkReport: makeSyntheticMainstreamReport({
      heCand: 23,
      mbppCand: 14,
      gsmCand: 22,
      mmluCand: 17,
      ifCand: 20
    }),
    incumbentBenchmarkReport: fourSuiteIncumbent
  });

  // Shared 100 items: candidate (23+22+17+20)/100 = 0.82 vs incumbent (19+22+16+21)/100 = 0.78 => +0.04
  assert.equal(verdict.mainstreamBenchmarkVerdict.metrics.aggregateDeltaVsIncumbent, 0.04);
  assert.equal(verdict.eligibleForGgufPromotion, true);
});
