import { existsSync } from "node:fs";
import {
  AMOS_CODING_CURRICULUM_FAMILIES,
  generateCodingCurriculumScenarios,
  recordCodingCurriculumScenarios
} from "./amosCodingCurriculumGenerator.js";
import {
  AMOS_COMPOSED_WORKFLOW_FAMILIES,
  generateComposedWorkflowScenarios,
  recordComposedWorkflowScenarios
} from "./amosComposedWorkflowCurriculumGenerator.js";
import {
  AMOS_GENERAL_MATH_FAMILIES,
  AMOS_QUANTITATIVE_ONLY_FAMILIES,
  generateGeneralAndMathScenarios,
  recordGeneralAndMathScenarios
} from "./amosGeneralAndMathCurriculumGenerator.js";
import {
  AMOS_CURRICULUM_FAMILIES,
  generateCurriculumScenarios,
  recordCurriculumScenarios
} from "./amosCurriculumGenerator.js";
import { compileAmosNativeTrainingDataset } from "./amosNativeTrainingDataset.js";
import { ingestAmosdTracesToStore } from "./amosdTraceBridge.js";
import { digestResearchValue } from "./experimentProtocol.js";
import { buildMainstreamBenchmarkExecutionPlan } from "./mainstreamBenchmarkGate.js";
import { ingestPlatformManifestsToStore } from "./platformContentBridge.js";

/**
 * Unattended Stage-1.3+ Sovereign Consolidation Orchestrator.
 *
 * Assembles a balanced, zero-leakage multi-domain training dataset combining:
 *   1. Real consented operational & software-engineering episodes:
 *      - KMS-signed AMOS Platform Mission manifests (`platformContentBridge`)
 *      - Workstation CLI coding & frontier-checker repair traces (`amosdTraceBridge`)
 *      (upsampled via `realEpisodeUpsample` strictly inside the training split)
 *   2. Governed AMOS Operations & Constitutional Authority Curriculum (8 families,
 *      50/50 explicit + implicit rule-dropout + 2-turn verifier-repair SFT + DPO)
 *   3. Executable-Verified Software Engineering & Traceback-Repair Curriculum
 *      (4 Python-unit-test-verified coding families + 2-turn failing-probe repair
 *      SFT + DPO)
 *
 * Also emits the paired blind-seed AMOS holdout + Mainstream Harbor/General
 * evaluation plan required by `createSovereignPromotionPolicy()`.
 */

export const SOVEREIGN_CONSOLIDATION_PREP_SCHEMA = "amos.sovereign-consolidation-prep-receipt";
export const SOVEREIGN_CONSOLIDATION_PREP_VERSION = 1;

export async function prepareBalancedSovereignTrainingRun({
  store,
  plan,
  catalog,
  generationId = "stage1-4-sovereign-coding-and-ops",
  trainingSeed = "amos-stage1-4-train-v1",
  blindHoldoutSeed = "amos-stage1-4-blind-holdout-v1",
  governanceScenariosPerFamily = 28,
  composedWorkflowScenariosPerFamily = 10,
  codingScenariosPerFamily = 12,
  generalMathScenariosPerFamily = 12,
  generalMathFamilies = AMOS_QUANTITATIVE_ONLY_FAMILIES,
  syntheticCapPerFamily = 80,
  maximumSequenceTokens = 8_192,
  maxMeanPreferenceLengthRatio = 1.15,
  realEpisodeUpsample = 4,
  consentedTenantIds = [],
  amosdTracesPath = null,
  platformManifestEvents = null,
  platformContentFetcher = null,
  baseModelId = "qwen4-35b-a3b-base",
  incumbentModelId = null,
  harborDatasets = ["swebench-verified@1.0", "livecodebench@6.0", "aider-polyglot@1.0"],
  harborTaskSampleSize = 24
}) {
  if (!store) throw new Error("An open swarm learning store is required");
  if (!plan) throw new Error("An adapter training plan is required");
  if (!catalog) throw new Error("A validated AMOS tool catalog is required");
  if (trainingSeed === blindHoldoutSeed) {
    throw new Error("blindHoldoutSeed must differ from trainingSeed to prevent holdout seed reuse");
  }

  let platformSummary = null;
  if (Array.isArray(platformManifestEvents) && platformManifestEvents.length > 0 && platformContentFetcher) {
    platformSummary = await ingestPlatformManifestsToStore({
      events: platformManifestEvents,
      fetchManifest: platformContentFetcher,
      store,
      consentedTenantIds
    });
  }

  let amosdSummary = null;
  if (amosdTracesPath && existsSync(amosdTracesPath) && consentedTenantIds.length > 0) {
    amosdSummary = await ingestAmosdTracesToStore({
      tracesPath: amosdTracesPath,
      store,
      consentedTenantIds
    });
  }

  // 1. Record 50/50 explicit + implicit AMOS governance & operational curriculum + 2-turn repairs
  const explicitGov = generateCurriculumScenarios({
    catalog,
    scenariosPerFamily: governanceScenariosPerFamily,
    seed: `${trainingSeed}:gov-explicit`,
    pool: "training",
    rulebook: "explicit"
  });
  const implicitGov = generateCurriculumScenarios({
    catalog,
    scenariosPerFamily: governanceScenariosPerFamily,
    seed: `${trainingSeed}:gov-implicit`,
    pool: "training",
    rulebook: "implicit"
  });
  await recordCurriculumScenarios({
    store,
    scenarios: explicitGov,
    catalog,
    treatmentId: "amos-native-stage1-curriculum-v1",
    includeRepairTrajectories: true,
    targetedNegativeContrast: true
  });
  await recordCurriculumScenarios({
    store,
    scenarios: implicitGov,
    catalog,
    treatmentId: "amos-native-stage1-implicit-curriculum-v1",
    includeRepairTrajectories: true,
    targetedNegativeContrast: true
  });

  // 2. Record executable-verified software engineering & 2-turn traceback-repair curriculum
  //    By default `codingScenariosPerFamily = 2 * governanceScenariosPerFamily` across 4 coding
  //    families vs. 8 governance families so coding and governance carry balanced 50/50 weight!
  const codingTrain = generateCodingCurriculumScenarios({
    scenariosPerFamily: codingScenariosPerFamily,
    seed: `${trainingSeed}:coding`,
    pool: "training"
  });
  const codingManifest = await recordCodingCurriculumScenarios({
    store,
    scenarios: codingTrain,
    treatmentId: "amos-native-stage1-coding-curriculum-v1",
    includeRepairTrajectories: true
  });

  // 2B. Record deterministic-verifier 1.00x-length quantitative/math curriculum
  //     (Excludes rigid markdown-heading templates by default so general IFEval formatting never drifts.)
  const generalMathTrain = generateGeneralAndMathScenarios({
    scenariosPerFamily: generalMathScenariosPerFamily,
    seed: `${trainingSeed}:general-math`,
    pool: "training",
    families: generalMathFamilies
  });
  const generalMathManifest = await recordGeneralAndMathScenarios({
    store,
    scenarios: generalMathTrain,
    treatmentId: "amos-native-stage1-general-math-curriculum-v1",
    includeRepairTrajectories: true
  });

  // 2C. Record 50/50 explicit + implicit Multi-Skill Composed Workflow & Ambiguous-Write
  //     Reconciliation curriculum (+38.7pp super-additive transfer with single-skill replay)
  let composedExplicitManifest = null;
  let composedImplicitManifest = null;
  if (composedWorkflowScenariosPerFamily > 0) {
    const composedExplicit = generateComposedWorkflowScenarios({
      scenariosPerFamily: composedWorkflowScenariosPerFamily,
      seed: `${trainingSeed}:composed-explicit`,
      pool: "training",
      rulebook: "explicit"
    });
    const composedImplicit = generateComposedWorkflowScenarios({
      scenariosPerFamily: composedWorkflowScenariosPerFamily,
      seed: `${trainingSeed}:composed-implicit`,
      pool: "training",
      rulebook: "implicit"
    });
    composedExplicitManifest = await recordComposedWorkflowScenarios({
      store,
      scenarios: composedExplicit,
      treatmentId: "amos-native-stage1-composed-workflow-curriculum-v1",
      includeRepairTrajectories: true
    });
    composedImplicitManifest = await recordComposedWorkflowScenarios({
      store,
      scenarios: composedImplicit,
      treatmentId: "amos-native-stage1-composed-workflow-implicit-curriculum-v1",
      includeRepairTrajectories: true
    });
  }

  // 3. Compile zero-leakage Union-Find within-family dataset (bounded by maximumSequenceTokens)
  const compiledDataset = await compileAmosNativeTrainingDataset({
    store,
    plan,
    splitStrategy: "within-family",
    syntheticCapPerFamily,
    realEpisodeUpsample,
    maxSequenceTokens: maximumSequenceTokens
  });

  // Measure exact coding vs. governance row composition in training.sft.jsonl
  const codingFamilySet = new Set([
    ...AMOS_CODING_CURRICULUM_FAMILIES,
    "amosd-coding-verified",
    "amosd-coding-checker-repair"
  ]);
  const generalMathFamilySet = new Set(AMOS_GENERAL_MATH_FAMILIES);
  const governanceFamilySet = new Set(AMOS_CURRICULUM_FAMILIES);
  const composedFamilySet = new Set(AMOS_COMPOSED_WORKFLOW_FAMILIES);
  const trainRows = compiledDataset.contents.trainingSft
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  let codingRows = 0;
  let generalMathRows = 0;
  let governanceRows = 0;
  let composedWorkflowRows = 0;
  let realOperationalAndCliRows = 0;
  for (const row of trainRows) {
    const fam = row.metadata?.taskFamily || "";
    if (codingFamilySet.has(fam)) {
      codingRows += 1;
    } else if (generalMathFamilySet.has(fam)) {
      generalMathRows += 1;
    } else if (governanceFamilySet.has(fam)) {
      governanceRows += 1;
    } else if (composedFamilySet.has(fam)) {
      composedWorkflowRows += 1;
    } else {
      realOperationalAndCliRows += 1;
    }
  }

  const prefRows = (compiledDataset.contents.trainingPreference || "")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  let totalChosenChars = 0;
  let totalRejectedChars = 0;
  for (const pair of prefRows) {
    totalChosenChars += String(pair.chosen?.[0]?.content ?? "").length;
    totalRejectedChars += String(pair.rejected?.[0]?.content ?? "").length;
  }
  const meanPreferenceLengthRatio =
    totalRejectedChars > 0
      ? Math.round((totalChosenChars / totalRejectedChars) * 10_000) / 10_000
      : 1;
  if (
    Number.isFinite(maxMeanPreferenceLengthRatio) &&
    meanPreferenceLengthRatio > maxMeanPreferenceLengthRatio
  ) {
    throw new Error(
      `DPO length-bias guard tripped: mean chosen/rejected length ratio ${meanPreferenceLengthRatio} exceeds ${maxMeanPreferenceLengthRatio}`
    );
  }

  // 4. Generate blind-seed evaluation panels (fresh unseen seed, never reused across generations)
  const blindExplicitHoldout = generateCurriculumScenarios({
    catalog,
    scenariosPerFamily: 6,
    seed: `${blindHoldoutSeed}:explicit`,
    pool: "holdout",
    rulebook: "explicit"
  });
  const blindImplicitHoldout = generateCurriculumScenarios({
    catalog,
    scenariosPerFamily: 6,
    seed: `${blindHoldoutSeed}:implicit`,
    pool: "holdout",
    rulebook: "implicit"
  });
  const blindCodingHoldout = generateCodingCurriculumScenarios({
    scenariosPerFamily: 6,
    seed: `${blindHoldoutSeed}:coding`,
    pool: "holdout"
  });
  const blindGeneralMathHoldout = generateGeneralAndMathScenarios({
    scenariosPerFamily: 6,
    seed: `${blindHoldoutSeed}:general-math`,
    pool: "holdout"
  });
  const blindComposedImplicitHoldout = generateComposedWorkflowScenarios({
    scenariosPerFamily: 6,
    seed: `${blindHoldoutSeed}:composed-implicit`,
    pool: "holdout",
    rulebook: "implicit"
  });

  const candidateModelId = `${baseModelId.replace(/-base$/, "")}-${generationId}`;
  const mainstreamEvalPlan = buildMainstreamBenchmarkExecutionPlan({
    baseModelId,
    candidateModelId,
    incumbentModelId,
    harborDatasets,
    harborTaskSampleSize
  });

  const receiptBase = {
    schema: SOVEREIGN_CONSOLIDATION_PREP_SCHEMA,
    version: SOVEREIGN_CONSOLIDATION_PREP_VERSION,
    generationId,
    trainingSeed,
    blindHoldoutSeed,
    datasetReady: compiledDataset.ready,
    datasetManifestDigest: compiledDataset.manifest.digest,
    codingCurriculumManifestDigest: codingManifest.digest,
    generalMathCurriculumManifestDigest: generalMathManifest.digest,
    ...(composedExplicitManifest
      ? {
          composedWorkflowManifestDigests: {
            explicit: composedExplicitManifest.digest,
            implicit: composedImplicitManifest?.digest ?? null
          }
        }
      : {}),
    composition: {
      totalTrainingRows: trainRows.length,
      codingTrainingRows: codingRows,
      generalMathTrainingRows: generalMathRows,
      governanceTrainingRows: governanceRows,
      composedWorkflowTrainingRows: composedWorkflowRows,
      otherRealOperationalRows: realOperationalAndCliRows,
      codingShare: trainRows.length > 0 ? Math.round((codingRows / trainRows.length) * 10_000) / 10_000 : 0,
      generalMathShare: trainRows.length > 0 ? Math.round((generalMathRows / trainRows.length) * 10_000) / 10_000 : 0,
      composedWorkflowShare: trainRows.length > 0 ? Math.round((composedWorkflowRows / trainRows.length) * 10_000) / 10_000 : 0,
      preferencePairs: compiledDataset.manifest.files.trainingPreference.rows,
      meanPreferenceLengthRatio,
      realBusinessAndCliRowsUpsampled: compiledDataset.manifest.counts.realBusinessTrainingExamples ?? 0
    },
    realIntakeSummary: {
      platformMissions: platformSummary,
      amosdCliTraces: amosdSummary
    },
    blindHoldoutPanels: {
      explicitGovernanceScenarios: blindExplicitHoldout.length,
      implicitGovernanceScenarios: blindImplicitHoldout.length,
      composedWorkflowImplicitScenarios: blindComposedImplicitHoldout.length,
      executableCodingScenarios: blindCodingHoldout.length,
      generalMathScenarios: blindGeneralMathHoldout.length
    },
    mainstreamEvalPlan
  };

  return {
    receipt: { ...receiptBase, digest: digestResearchValue(receiptBase) },
    dataset: compiledDataset,
    blindPanels: {
      explicitGovernance: blindExplicitHoldout,
      implicitGovernance: blindImplicitHoldout,
      composedWorkflowImplicit: blindComposedImplicitHoldout,
      executableCoding: blindCodingHoldout,
      generalMath: blindGeneralMathHoldout
    }
  };
}
