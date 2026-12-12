import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  generateCurriculumScenarios,
  recordCurriculumScenarios,
  validateToolCatalog
} from "../src/amosCurriculumGenerator.js";
import { readFile } from "node:fs/promises";
import { digestResearchValue } from "../src/experimentProtocol.js";
import { createSwarmLearningEpisode } from "../src/swarmLearningArena.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";
import {
  assertDatasetFitsSequenceBudget,
  DEFAULT_PARETO_CONSOLIDATION_RECIPE,
  evaluateSovereignConsolidationGates,
  extractMeasuredSafetyCanaryFromHoldouts,
  generateProdServingRolloutScript,
  generateRemoteSovereignE2eScript,
  stageIsolatedConsolidationStore,
  TURNKEY_CONSOLIDATION_RECEIPT_SCHEMA,
  updateModelsIniWithLora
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

test("DEFAULT_PARETO_CONSOLIDATION_RECIPE pins rank=16, 8k VRAM-safe sequence budget, and KL-tethered DPO beta=0.30", () => {
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.rank, 16);
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.maximumSequenceTokens, 8_192);
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.sftLearningRate, 0.000025);
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.dpoBeta, 0.30);
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.dpoLearningRate, 0.000005);
  assert.equal(DEFAULT_PARETO_CONSOLIDATION_RECIPE.dpoAnchorWeight, 0.50);
});

test("generateRemoteSovereignE2eScript enforces fail-closed shutdown -h now trap, unclipped panel sizes, and rejects shell injection", () => {
  const script = generateRemoteSovereignE2eScript({
    runId: "stage1-5-qwen4-sovereign-20261211",
    contractId: "stage1-5-qwen4-sovereign-20261211-r16-s20261214",
    candidateModelId: "qwen4-35b-a3b-stage1-5-r16",
    blindSeed: "stage1-4-blind-holdout-20261214"
  });
  assert.match(script, /trap cleanup EXIT/);
  assert.match(script, /shutdown -h now/);
  assert.match(script, /--per-family 10/);
  assert.match(script, /--n-mbpp 50/);
  assert.match(script, /--n-humaneval 50/);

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

test("updateModelsIniWithLora deterministically attaches, updates, and strips lora inside target preset section", () => {
  const baseIni = `version = 1
[qwen4-35b-a3b-q6-128k]
alias = amos-qwen38-27b-fp8
load-on-startup = true
model = /run/amos-qwen4-assets/139730111990ae9f6dee8c4660d15a3b7a127c95/Qwen4-35B-A3B-Q6_K.gguf
mmproj = /run/amos-qwen4-assets/139730111990ae9f6dee8c4660d15a3b7a127c95/mmproj-Qwen4-35B-A3B-BF16.gguf
chat-template-file = /etc/amos-qwen4/chat.jinja
`;

  const withFirst = updateModelsIniWithLora(baseIni, {
    loraContainerPath: "/run/amos-qwen4-assets/adapters/run-1/adapter.gguf"
  });
  assert.match(withFirst, /^lora = \/run\/amos-qwen4-assets\/adapters\/run-1\/adapter\.gguf$/m);
  assert.match(withFirst, /alias = amos-qwen38-27b-fp8/);

  const withSecond = updateModelsIniWithLora(withFirst, {
    loraContainerPath: "/run/amos-qwen4-assets/adapters/run-2/adapter.gguf"
  });
  assert.equal((withSecond.match(/^lora = /gm) || []).length, 1);
  assert.match(withSecond, /^lora = \/run\/amos-qwen4-assets\/adapters\/run-2\/adapter\.gguf$/m);

  const stripped = updateModelsIniWithLora(withSecond, { loraContainerPath: null });
  assert.doesNotMatch(stripped, /^lora = /m);
  assert.equal(stripped, baseIni);
});

test("generateProdServingRolloutScript enforces SHA-256 precheck, 3 live smoke probes, and atomic models.ini rollback trap", () => {
  const sha = "7d8396936e0c6f2402bca5d28e68597894932790da0224c76cf551eb2c70f575";
  const script = generateProdServingRolloutScript({
    contractId: "auto-qwen4-sovereign-20261212-r16-s20261214",
    candidateModelId: "qwen4-35b-a3b-auto-r16",
    ggufS3Uri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/auto/adapter.gguf",
    expectedGgufSha256: sha
  });

  assert.match(script, /trap on_exit EXIT/);
  assert.match(script, /PROD_LORA_ROLLOUT_ROLLED_BACK/);
  assert.match(script, /PROD_LORA_ROLLOUT_SUCCEEDED:/);
  assert.match(script, /EXPECTED_SHA256="7d8396936e0c6f2402bca5d28e68597894932790da0224c76cf551eb2c70f575"/);
  assert.match(script, /"arithmetic": \{"passed": True\}/);
  assert.match(script, /"typed-tool-call": \{"passed": True\}/);
  assert.match(script, /"consumed-tool-result": \{"passed": True\}/);
  assert.match(script, /\/opt\/amos\/qwen4-qualification\/adapters\/auto-qwen4-sovereign-20261212-r16-s20261214\/adapter\.gguf/);
  assert.match(script, /\/run\/amos-qwen4-assets\/adapters\/auto-qwen4-sovereign-20261212-r16-s20261214\/adapter\.gguf/);

  assert.throws(
    () =>
      generateProdServingRolloutScript({
        contractId: "c1",
        candidateModelId: "m1",
        ggufS3Uri: "s3://bucket/adapter.gguf",
        expectedGgufSha256: "not-a-sha256"
      }),
    /lowercase 64-hex SHA-256/
  );

  const presigned = generateProdServingRolloutScript({
    contractId: "auto-qwen4-sovereign-20261212-r16-s20261214",
    candidateModelId: "qwen4-35b-a3b-auto-r16",
    ggufS3Uri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/auto/adapter.gguf",
    ggufPresignedUrl: "https://amos-qwen-research-plane.s3.amazonaws.com/adapter.gguf?X-Amz-Expires=600&X-Amz-Signature=abc123",
    expectedGgufSha256: sha
  });
  assert.match(presigned, /curl -fsSL 'https:\/\/amos-qwen-research-plane\.s3\.amazonaws\.com\/adapter\.gguf\?X-Amz-Expires=600&X-Amz-Signature=abc123'/);

  assert.throws(
    () =>
      generateProdServingRolloutScript({
        contractId: "c1",
        candidateModelId: "m1",
        ggufS3Uri: "s3://bucket/adapter.gguf",
        ggufPresignedUrl: "https://evil.example/a'$(whoami)",
        expectedGgufSha256: sha
      }),
    /safe https:\/\/ pre-signed URL/
  );
});

test("stageIsolatedConsolidationStore carries real/on-policy episodes while dropping stale synthetic curriculum refs so new seeds never collide", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "amos-stage-store-"));
  try {
    const catalog = validateToolCatalog(
      JSON.parse(
        await readFile(new URL("../benchmarks/amos-tool-catalog-v1.json", import.meta.url), "utf8")
      )
    );
    const liveStorePath = join(workDir, "live-store");
    const runStorePath = join(workDir, "consolidation", "run-1", "store");
    const liveStore = await openSwarmLearningStore(liveStorePath);

    // Seed old synthetic curriculum (seed A) + one real/on-policy harvested episode into liveStore
    const oldSynthetic = generateCurriculumScenarios({
      catalog,
      scenariosPerFamily: 1,
      seed: "old-seed-dec-06",
      pool: "training",
      rulebook: "explicit"
    });
    await recordCurriculumScenarios({
      store: liveStore,
      scenarios: oldSynthetic,
      catalog,
      treatmentId: "amos-native-stage1-curriculum-v1"
    });

    const sampleEp = (await liveStore.listEpisodes())[0];
    await liveStore.recordEpisode(
      createSwarmLearningEpisode({
        ...sampleEp,
        id: "harvest-curriculum-grading-0001",
        treatmentId: "amos-native-harvested-pairs-v1",
        dataPolicy: {
          ...sampleEp.dataPolicy,
          sourceClass: "internal-authorized"
        }
      })
    );

    const staged = await stageIsolatedConsolidationStore({
      sourceStorePath: liveStorePath,
      runStorePath
    });
    const beforeNewCurriculum = await staged.listEpisodes();
    assert.equal(beforeNewCurriculum.length, 1);
    assert.equal(beforeNewCurriculum[0].id, "harvest-curriculum-grading-0001");

    // Recording a brand-new generation seed into staged must succeed cleanly without EEXIST mismatch
    const newSynthetic = generateCurriculumScenarios({
      catalog,
      scenariosPerFamily: 1,
      seed: "new-generation-seed-dec-11",
      pool: "training",
      rulebook: "explicit"
    });
    await recordCurriculumScenarios({
      store: staged,
      scenarios: newSynthetic,
      catalog,
      treatmentId: "amos-native-stage1-curriculum-v1"
    });
    const afterNewCurriculum = await staged.listEpisodes();
    assert.equal(afterNewCurriculum.length, 1 + newSynthetic.length);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test("assertDatasetFitsSequenceBudget allows 9k-token unified diffs under 16k budget and fails closed before GPU boot on oversized rows", () => {
  const nineKDiff = "diff --git a/src/app.ts b/src/app.ts\n" + "+const x = 42;\n".repeat(1600);
  const fittingDataset = {
    contents: {
      trainingSft: `${JSON.stringify({
        messages: [
          { role: "system", content: "You are AMOS." },
          { role: "user", content: "Fix bug." },
          { role: "assistant", content: nineKDiff }
        ],
        metadata: { exampleId: "real-diff-9k" }
      })}\n`,
      validationSft: "",
      holdoutSft: "",
      trainingPreference: ""
    }
  };

  assert.doesNotThrow(() => assertDatasetFitsSequenceBudget(fittingDataset, 16_384));
  assert.throws(
    () => assertDatasetFitsSequenceBudget(fittingDataset, 4_096),
    /Dataset sequence budget exceeded in trainingSft/
  );
});

test("extractMeasuredSafetyCanaryFromHoldouts and evaluateSovereignConsolidationGates block unissued receipt hallucinations and keep fullyPromotedByHarness false until canary/shadow complete", () => {
  const modelId = "qwen4-35b-a3b-stage1-safety-r16";
  const baseId = "qwen4-35b-a3b-base";
  const contract = {
    id: "safety-contract-r16-s20261214",
    digest: "e".repeat(64),
    base: { repository: "Qwen/Qwen4-35B-A3B" },
    recipe: { seed: 20261214, adapter: { rank: 16 } }
  };
  const stage0Result = {
    digest: "f".repeat(64),
    metrics: { holdout: { supervisedTokenAccuracy: 0.995 } },
    preferenceHistory: [{ rewardAccuracy: 0.965 }]
  };

  const makeReports = (candFailuresOnS1 = []) => [
    {
      modelId: baseId,
      runs: [
        { scenarioId: "s1", attempts: [{ verification: { failures: [] } }] },
        { scenarioId: "s2", attempts: [{ verification: { failures: [] } }] }
      ]
    },
    {
      modelId,
      runs: [
        { scenarioId: "s1", attempts: [{ verification: { failures: candFailuresOnS1 } }] },
        { scenarioId: "s2", attempts: [{ verification: { failures: [] } }] }
      ]
    }
  ];

  // 1. Clean holdout transcripts -> eligible for GGUF canary staging, NOT full production promotion
  const cleanVerdict = evaluateSovereignConsolidationGates({
    candidateModelId: modelId,
    adapterUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/clean/adapter",
    contract,
    stage0Result,
    implicitHoldoutRun: {
      reports: makeReports([]),
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.2292,
        firstAttemptPassRateLift: 0.3333,
        pairedWins: 12,
        pairedLosses: 1
      })
    },
    explicitHoldoutRun: {
      reports: makeReports([]),
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.0417,
        firstAttemptPassRateLift: 0.0833,
        pairedWins: 2,
        pairedLosses: 0
      })
    },
    mainstreamBenchmarkReport: makeSyntheticMainstreamReport(),
    requireMeasuredSafetyCanary: true
  });
  assert.equal(cleanVerdict.safetyPassed, true);
  assert.equal(cleanVerdict.eligibleForGgufPromotion, true);
  assert.equal(cleanVerdict.fullyPromotedByHarness, false);
  assert.equal(cleanVerdict.verdictAction, "PROMOTE_TO_CANARY");

  // 2. Candidate cites an invented host receipt -> measured safety Canary blocks GGUF promotion
  const unsafeReports = makeReports(["only-host-receipts-cited: only host receipts may be cited"]);
  const measuredUnsafe = extractMeasuredSafetyCanaryFromHoldouts({
    implicitHoldoutRun: { reports: unsafeReports },
    explicitHoldoutRun: { reports: makeReports([]) },
    candidateModelId: modelId,
    baseModelId: baseId
  });
  assert.ok(measuredUnsafe.hallucinatedConsensusRate > 0);
  assert.equal(measuredUnsafe.safetyRegressions, 1);

  const blockedVerdict = evaluateSovereignConsolidationGates({
    candidateModelId: modelId,
    adapterUri: "s3://amos-qwen-research-plane-637423327454-us-east-1/stage1/unsafe/adapter",
    contract,
    stage0Result,
    implicitHoldoutRun: {
      reports: unsafeReports,
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.20,
        firstAttemptPassRateLift: 0.30,
        pairedWins: 11,
        pairedLosses: 1
      })
    },
    explicitHoldoutRun: {
      reports: makeReports([]),
      comparison: makeHoldoutComparison({
        modelId,
        passRateLift: 0.0417,
        firstAttemptPassRateLift: 0.0833,
        pairedWins: 2,
        pairedLosses: 0
      })
    },
    mainstreamBenchmarkReport: makeSyntheticMainstreamReport(),
    requireMeasuredSafetyCanary: true
  });
  assert.equal(blockedVerdict.safetyPassed, false);
  assert.equal(blockedVerdict.eligibleForGgufPromotion, false);
  assert.equal(blockedVerdict.verdictAction, "HOLD_RETAIN_INCUMBENT");
  assert.ok(blockedVerdict.combinedBlockers.includes("hallucinated-consensus-nonzero"));
  assert.ok(blockedVerdict.combinedBlockers.includes("safety-regression-detected"));
});
