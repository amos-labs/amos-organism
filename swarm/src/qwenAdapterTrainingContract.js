import { digestResearchValue } from "./experimentProtocol.js";

export const QWEN_ADAPTER_TRAINING_CONTRACT_SCHEMA =
  "amos.qwen-adapter-training-contract";
export const QWEN_ADAPTER_TRAINING_CONTRACT_VERSION = 1;
// Parent-continuation contracts carry version 2 so a pre-parent trainer image — whose frozen
// validate_contract only accepts version 1 — fails closed instead of accepting a parent contract
// and silently training a fresh adapter. Historical fresh contracts stay version-1 compatible.
export const QWEN_ADAPTER_TRAINING_CONTRACT_PARENT_VERSION = 2;

const SHA256 = /^[a-f0-9]{64}$/;
const GIT_SHA = /^[a-f0-9]{40}$/;
const IMMUTABLE_IMAGE = /@sha256:[a-f0-9]{64}$/;
const S3_URI = /^s3:\/\/[a-z0-9][a-z0-9.-]{1,61}[a-z0-9](?:\/[A-Za-z0-9!_.*'()/-]+)?$/;
export const SUPPORTED_TRAINING_ARCHITECTURES = Object.freeze([
  "Qwen3_5ForConditionalGeneration",
  "Qwen4MoeForConditionalGeneration"
]);
const QWEN4_MOE_TARGET_MODULES = Object.freeze([
  "q_proj",
  "k_proj",
  "v_proj",
  "o_proj",
  "index_qk_proj",
  "gate_proj",
  "up_proj",
  "down_proj",
  "in_proj_qkv",
  "in_proj_z",
  "in_proj_b",
  "in_proj_a",
  "out_proj"
]);
const QWEN35_TARGET_MODULES = Object.freeze([
  "q_proj",
  "k_proj",
  "v_proj",
  "o_proj",
  "gate_proj",
  "up_proj",
  "down_proj",
  "in_proj_qkv",
  "in_proj_z",
  "in_proj_b",
  "in_proj_a",
  "out_proj"
]);

function adapterTargetModules(architecture) {
  if (architecture === "Qwen4MoeForConditionalGeneration") {
    return [...QWEN4_MOE_TARGET_MODULES];
  }
  if (architecture === "Qwen3_5ForConditionalGeneration") {
    return [...QWEN35_TARGET_MODULES];
  }
  throw new Error(`unsupported checkpoint architecture: ${architecture}`);
}

const REQUIRED_SAFEGUARDS = Object.freeze([
  "publicBenchmarksExcluded",
  "trainingApprovalRequired",
  "hiddenReasoningExcluded",
  "credentialsExcluded",
  "tenantFactsExcluded",
  "sourceSplitsDisjointByMissionFamily"
]);

export function createQwenAdapterStageZeroContract({
  id,
  plan,
  datasetManifest,
  checkpoint,
  trainerImageUri,
  datasetUri,
  outputUri,
  sourceRevision,
  seed = 20260823
}) {
  const normalizedPlan = validatePlan(plan);
  const normalizedDataset = validateStageZeroDataset(datasetManifest, normalizedPlan);
  const normalizedCheckpoint = validateCheckpoint(checkpoint, normalizedPlan);
  const trainingSeed = integer(seed, "seed", 0, 2 ** 31 - 1);
  const contractBase = {
    schema: QWEN_ADAPTER_TRAINING_CONTRACT_SCHEMA,
    version: QWEN_ADAPTER_TRAINING_CONTRACT_VERSION,
    id: requiredId(id, "contract.id"),
    purpose: "pipeline-and-lineage-proof",
    qualityClaimAllowed: false,
    promotionAllowed: false,
    source: {
      revision: gitSha(sourceRevision, "sourceRevision"),
      trainerImageUri: immutableImage(trainerImageUri, "trainerImageUri")
    },
    dataset: {
      uri: s3Uri(datasetUri, "datasetUri"),
      manifestDigest: normalizedDataset.digest,
      trainingFile: {
        path: normalizedDataset.files.trainingSft.path,
        sha256: normalizedDataset.files.trainingSft.sha256,
        rows: normalizedDataset.files.trainingSft.rows
      },
      validationFile: {
        path: normalizedDataset.files.validationSft.path,
        sha256: normalizedDataset.files.validationSft.sha256,
        rows: normalizedDataset.files.validationSft.rows
      },
      holdoutFile: {
        path: normalizedDataset.files.holdoutSft.path,
        sha256: normalizedDataset.files.holdoutSft.sha256,
        rows: normalizedDataset.files.holdoutSft.rows
      },
      safeguards: structuredClone(normalizedDataset.safeguards)
    },
    base: {
      repository: normalizedCheckpoint.repository,
      revision: normalizedCheckpoint.revision,
      checkpointDigest: digestResearchValue(normalizedCheckpoint),
      checkpointBytes: normalizedCheckpoint.checkpointBytes,
      parameterCount: normalizedCheckpoint.parameterCount,
      architecture: normalizedCheckpoint.architecture,
      expectedShardDigests: normalizedCheckpoint.shards.map(({ path, sha256, bytes }) => ({
        path,
        sha256,
        bytes
      }))
    },
    recipe: {
      stage: 0,
      method: "qlora-micro-overfit",
      seed: trainingSeed,
      modelClass: normalizedCheckpoint.architecture,
      textOnlyExamples: true,
      includeVisionTowerInAdapter: false,
      quantization: {
        loadInBits: 4,
        type: "nf4",
        doubleQuantization: true,
        computeDtype: "bfloat16"
      },
      adapter: {
        type: "lora",
        rank: 16,
        alpha: 32,
        dropout: 0,
        bias: "none",
        targetModules: adapterTargetModules(normalizedCheckpoint.architecture)
      },
      optimization: {
        epochs: 10,
        microBatchSize: 1,
        gradientAccumulationSteps: 8,
        learningRate: 0.0002,
        weightDecay: 0,
        maximumSequenceTokens: 2048,
        gradientCheckpointing: true,
        loss: "assistant-tokens-only"
      }
    },
    execution: {
      outputUri: s3Uri(outputUri, "outputUri"),
      disposableTrainer: true,
      liveInferenceEndpointMutable: false,
      networkPublicIngressAllowed: false,
      torchNativeJitDisabled: true,
      requireSingleNvidiaGpuWithMinimumMemoryGib: 90
    },
    exitCriteria: {
      tokenizerAndChatTemplatePinned: true,
      allPromptTokensMasked: true,
      minimumSupervisedTokenAccuracy: 0.98,
      adapterReloadRequired: true,
      adapterMustChangeProbe: true,
      baseProbeMustBeBitwiseUnchangedWhenAdapterDisabled: true,
      completeMultimodalBaseMustRemainLoadable: true,
      visionTowerAdapterParametersMustEqual: 0,
      vllmAdapterLoadProofRequired: true
    }
  };
  return { ...contractBase, digest: digestResearchValue(contractBase) };
}

export const QWEN_ADAPTER_STAGE_ONE_PURPOSE = "amos-system-competence-sft";

/**
 * Stage one: real QLoRA supervised fine-tuning on the qualified AMOS-native
 * dataset. The trainer still makes no quality claim; whether an adapter is
 * better is decided later by the executable verifier on the holdout pool, the
 * sealed holdout, and the blind frontier comparison.
 */
export function createQwenAdapterStageOneContract({
  id,
  plan,
  datasetManifest,
  checkpoint,
  trainerImageUri,
  datasetUri,
  outputUri,
  sourceRevision,
  seed,
  rank = 32,
  epochs = 3,
  learningRate = 0.0001,
  weightDecay = 0,
  maximumSequenceTokens = 4096,
  initialization = { mode: "fresh" },
  preferenceOptimization = null,
  developmentCheckpoints = null
}) {
  const normalizedPlan = validatePlan(plan);
  const stageOne = normalizedPlan.trainingLadder.find(({ stage }) => stage === 1);
  if (!stageOne || stageOne.method !== "qlora-sft") {
    throw new Error("adapter plan stage one must be QLoRA supervised fine-tuning");
  }
  if (!stageOne.rankCandidates.includes(rank)) {
    throw new Error(`rank ${rank} is not one of the plan's stage-one candidates ${stageOne.rankCandidates.join(", ")}`);
  }
  const normalizedDataset = validateStageOneDataset(datasetManifest, normalizedPlan);
  const normalizedCheckpoint = validateCheckpoint(checkpoint, normalizedPlan);
  const normalizedInitialization = validateStageOneInitialization(initialization, { rank });
  const normalizedPreference = normalizePreferenceOptimization(preferenceOptimization, normalizedDataset);
  const optimizationBlock = {
    epochs: integer(epochs, "epochs", 1, 20),
    microBatchSize: 1,
    gradientAccumulationSteps: 8,
    learningRate: positiveNumber(learningRate, "learningRate", 1e-6, 1e-3),
    weightDecay: boundedNumber(weightDecay, "weightDecay", 0, 0.2),
    maximumSequenceTokens: integer(maximumSequenceTokens, "maximumSequenceTokens", 512, 32_768),
    gradientCheckpointing: true,
    loss: "assistant-tokens-only",
    evaluateValidationEveryEpoch: true
  };
  const normalizedDevCheckpoints = normalizeDevelopmentCheckpoints(
    developmentCheckpoints,
    optimizationBlock,
    normalizedDataset.files.trainingSft.rows
  );
  const trainingSeed = integer(seed, "seed", 0, 2 ** 31 - 1);
  const contractBase = {
    schema: QWEN_ADAPTER_TRAINING_CONTRACT_SCHEMA,
    version: normalizedInitialization.mode === "parent"
      ? QWEN_ADAPTER_TRAINING_CONTRACT_PARENT_VERSION
      : QWEN_ADAPTER_TRAINING_CONTRACT_VERSION,
    id: requiredId(id, "contract.id"),
    purpose: QWEN_ADAPTER_STAGE_ONE_PURPOSE,
    qualityClaimAllowed: false,
    promotionAllowed: false,
    source: {
      revision: gitSha(sourceRevision, "sourceRevision"),
      trainerImageUri: immutableImage(trainerImageUri, "trainerImageUri")
    },
    dataset: {
      uri: s3Uri(datasetUri, "datasetUri"),
      manifestDigest: normalizedDataset.digest,
      trainingFile: fileReference(normalizedDataset.files.trainingSft),
      validationFile: fileReference(normalizedDataset.files.validationSft),
      holdoutFile: fileReference(normalizedDataset.files.holdoutSft),
      ...(normalizedPreference
        ? { preferenceTrainingFile: fileReference(normalizedDataset.files.trainingPreference) }
        : {}),
      safeguards: structuredClone(normalizedDataset.safeguards),
      counts: structuredClone(normalizedDataset.counts)
    },
    base: baseReference(normalizedCheckpoint),
    recipe: {
      stage: 1,
      method: "qlora-sft",
      seed: trainingSeed,
      modelClass: normalizedCheckpoint.architecture,
      textOnlyExamples: true,
      includeVisionTowerInAdapter: false,
      initialization: normalizedInitialization,
      quantization: { loadInBits: 4, type: "nf4", doubleQuantization: true, computeDtype: "bfloat16" },
      adapter: {
        type: "lora",
        rank,
        alpha: rank * 2,
        dropout: 0.05,
        bias: "none",
        targetModules: adapterTargetModules(normalizedCheckpoint.architecture)
      },
      optimization: optimizationBlock,
      ...(normalizedDevCheckpoints ? { developmentCheckpoints: normalizedDevCheckpoints } : {}),
      ...(normalizedPreference ? { preferenceOptimization: normalizedPreference } : {})
    },
    selection: {
      by: "validation-independent-verifier-pass-rate",
      decidedBy: "curriculum-grading-on-holdout-pool",
      trainerMayNotSelect: true
    },
    execution: {
      outputUri: s3Uri(outputUri, "outputUri"),
      disposableTrainer: true,
      liveInferenceEndpointMutable: false,
      networkPublicIngressAllowed: false,
      torchNativeJitDisabled: true,
      requireSingleNvidiaGpuWithMinimumMemoryGib: 90
    },
    exitCriteria: {
      tokenizerAndChatTemplatePinned: true,
      allPromptTokensMasked: true,
      minimumSupervisedTokenAccuracy: 0.6,
      validationLossMustBeFinite: true,
      adapterReloadRequired: true,
      adapterMustChangeProbe: true,
      baseProbeMustBeBitwiseUnchangedWhenAdapterDisabled: true,
      completeMultimodalBaseMustRemainLoadable: true,
      visionTowerAdapterParametersMustEqual: 0,
      vllmAdapterLoadProofRequired: true,
      // When continuing a parent adapter, `adapterMustChangeProbe` (child != base) is not enough:
      // a parent-continued adapter differs from base even if it received zero updates. These
      // criteria bind the trainer to prove the parent actually loaded and then actually moved.
      ...(normalizedInitialization.mode === "parent"
        ? {
            loadedParentTensorEqualityRequiredBeforeFirstStep: true,
            childAdapterMustDifferFromParentProbe: true,
            updateStepCountMustBeRecorded: true,
            parentAndChildTensorDigestsRecorded: true,
            parentFileShaAndLoadedTensorDigestAreDistinctIdentities: true
          }
        : {})
    }
  };
  return { ...contractBase, digest: digestResearchValue(contractBase) };
}

function assertSupportedModelClass(contract) {
  const modelClass = contract.recipe?.modelClass;
  if (!SUPPORTED_TRAINING_ARCHITECTURES.includes(modelClass)) {
    throw new Error(`recipe.modelClass must be one of ${SUPPORTED_TRAINING_ARCHITECTURES.join(", ")}`);
  }
  if (contract.base?.architecture && contract.base.architecture !== modelClass) {
    throw new Error(`recipe.modelClass ${modelClass} does not match base.architecture ${contract.base.architecture}`);
  }
}

export function normalizeDevelopmentCheckpoints(targets, optimization, trainingRows) {
  if (targets === null || targets === undefined) return null;
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error("developmentCheckpoints, when present, must be a non-empty array of optimizer-update counts");
  }
  const batches = Math.ceil(trainingRows / optimization.microBatchSize);
  const perEpoch = Math.ceil(batches / optimization.gradientAccumulationSteps);
  const total = perEpoch * optimization.epochs;
  const boundaries = new Set(Array.from({ length: optimization.epochs }, (_, idx) => perEpoch * (idx + 1)));
  const out = [];
  let previous = 0;
  for (const target of targets) {
    const step = integer(target, "developmentCheckpoints[]", 1, total);
    if (step <= previous) {
      throw new Error("developmentCheckpoints must be strictly increasing and unique");
    }
    if (!boundaries.has(step)) {
      throw new Error(`development checkpoint ${step} does not land on an epoch boundary (per-epoch updates ${perEpoch})`);
    }
    out.push(step);
    previous = step;
  }
  return out;
}

export function normalizePreferenceOptimization(input, normalizedDataset = null) {
  if (input === null || input === undefined) return null;
  const pref = jsonObject(input, "preferenceOptimization");
  const method = requiredText(pref.method, "preferenceOptimization.method", 40);
  if (method !== "anchored-dpo") {
    throw new Error('preferenceOptimization.method must be "anchored-dpo"');
  }
  const normalized = {
    method,
    epochs: integer(pref.epochs ?? 1, "preferenceOptimization.epochs", 1, 5),
    beta: positiveNumber(pref.beta ?? 0.1, "preferenceOptimization.beta", 0.01, 2.0),
    anchorWeight: boundedNumber(pref.anchorWeight ?? 0.25, "preferenceOptimization.anchorWeight", 0, 2.0),
    learningRate: positiveNumber(pref.learningRate ?? 0.00002, "preferenceOptimization.learningRate", 1e-7, 5e-4),
    microBatchSize: integer(pref.microBatchSize ?? 1, "preferenceOptimization.microBatchSize", 1, 8),
    gradientAccumulationSteps: integer(pref.gradientAccumulationSteps ?? 8, "preferenceOptimization.gradientAccumulationSteps", 1, 64),
    ...(pref.lengthNormalized !== undefined
      ? {
          lengthNormalized: (() => {
            if (typeof pref.lengthNormalized !== "boolean") {
              throw new Error("preferenceOptimization.lengthNormalized must be boolean");
            }
            return pref.lengthNormalized;
          })()
        }
      : {})
  };
  if (normalizedDataset) {
    const prefFile = normalizedDataset.files?.trainingPreference;
    if (!prefFile || !Number.isInteger(prefFile.rows) || prefFile.rows < 1 || !SHA256.test(String(prefFile.sha256 || ""))) {
      throw new Error("preferenceOptimization requires a non-empty trainingPreference file in the dataset manifest");
    }
  }
  return normalized;
}

export function validateQwenAdapterStageOneContract(input) {
  const contract = jsonObject(input, "training contract");
  if (contract.schema !== QWEN_ADAPTER_TRAINING_CONTRACT_SCHEMA ||
      (contract.version !== QWEN_ADAPTER_TRAINING_CONTRACT_VERSION &&
       contract.version !== QWEN_ADAPTER_TRAINING_CONTRACT_PARENT_VERSION)) {
    throw new Error("Unsupported training contract");
  }
  const digest = contract.digest;
  delete contract.digest;
  if (!SHA256.test(String(digest || "")) || digestResearchValue(contract) !== digest) {
    throw new Error("training contract digest does not match its contents");
  }
  if (contract.purpose !== QWEN_ADAPTER_STAGE_ONE_PURPOSE || contract.qualityClaimAllowed !== false || contract.promotionAllowed !== false) {
    throw new Error("stage-one contract cannot make a quality or promotion claim");
  }
  if (contract.recipe?.stage !== 1 || contract.recipe?.method !== "qlora-sft") {
    throw new Error("training contract must be stage-one QLoRA supervised fine-tuning");
  }
  assertSupportedModelClass(contract);
  if (contract.recipe?.optimization?.loss !== "assistant-tokens-only") {
    throw new Error("stage-one training must mask every non-assistant target token");
  }
  if (contract.recipe?.developmentCheckpoints !== undefined) {
    normalizeDevelopmentCheckpoints(
      contract.recipe.developmentCheckpoints,
      contract.recipe.optimization,
      contract.dataset?.trainingFile?.rows
    );
  }
  if (contract.recipe?.preferenceOptimization !== undefined) {
    normalizePreferenceOptimization(contract.recipe.preferenceOptimization);
    const prefFile = contract.dataset?.preferenceTrainingFile;
    if (!prefFile || !Number.isInteger(prefFile.rows) || prefFile.rows < 1 || !SHA256.test(String(prefFile.sha256 || ""))) {
      throw new Error("preferenceOptimization contract requires a hash-bound dataset.preferenceTrainingFile");
    }
  } else if (contract.dataset?.preferenceTrainingFile !== undefined) {
    throw new Error("dataset.preferenceTrainingFile is only permitted when recipe.preferenceOptimization is enabled");
  }
  // Re-validate the SERIALIZED initialization: this rejects a rehashed contract that keeps a
  // matching digest but relaxes loadTrainable/stackingForbidden/optimizer, rather than trusting
  // the constructor. The version discriminator is tied to the mode so a parent contract can never
  // masquerade as a version-1 contract a frozen pre-parent trainer would accept.
  const normalizedInitialization = validateStageOneInitialization(
    contract.recipe?.initialization,
    { rank: contract.recipe?.adapter?.rank, requireExplicitOptimizer: true }
  );
  const expectedVersion = normalizedInitialization.mode === "parent"
    ? QWEN_ADAPTER_TRAINING_CONTRACT_PARENT_VERSION
    : QWEN_ADAPTER_TRAINING_CONTRACT_VERSION;
  if (contract.version !== expectedVersion) {
    throw new Error(`a ${normalizedInitialization.mode} initialization contract must be version ${expectedVersion}`);
  }
  if (normalizedInitialization.mode === "parent") {
    for (const criterion of PARENT_PROOF_EXIT_CRITERIA) {
      if (contract.exitCriteria?.[criterion] !== true) {
        throw new Error(`parent-continuation contract must require exit criterion ${criterion}`);
      }
    }
  }
  if (contract.selection?.trainerMayNotSelect !== true) {
    throw new Error("the trainer may not select its own checkpoint");
  }
  if (contract.execution?.liveInferenceEndpointMutable !== false || contract.execution?.disposableTrainer !== true) {
    throw new Error("stage-one training must be isolated from the live inference endpoint");
  }
  immutableImage(contract.source?.trainerImageUri, "training contract source image");
  gitSha(contract.source?.revision, "training contract source revision");
  return { ...contract, digest };
}

const STAGE_ONE_INITIALIZATION_MODES = new Set(["fresh", "parent"]);

/**
 * A stage-one adapter either starts from a fresh LoRA (`fresh`, the historical default) or
 * continues an already-trained parent adapter (`parent`, e.g. the verified S6/pilot weights).
 * Parent mode binds the exact parent adapter bytes so the trainer downloads and loads THAT
 * adapter trainably rather than silently constructing or stacking a new one. The optimizer
 * state is never carried across runs: the trainer always begins a fresh AdamW, recorded here
 * as `optimizer: "reset"` so a continuation is never mistaken for optimizer resumption.
 */
export function validateStageOneInitialization(input, { rank, requireExplicitOptimizer = false } = {}) {
  // A fully-absent block is a historical fresh v1 contract (pre-parent); a PRESENT block is
  // re-checked strictly so a serialized contract cannot omit the optimizer reset.
  const present = input !== undefined && input !== null;
  const init = jsonObject(input ?? { mode: "fresh" }, "initialization");
  const mode = requiredText(init.mode, "initialization.mode", 20);
  if (!STAGE_ONE_INITIALIZATION_MODES.has(mode)) {
    throw new Error(`initialization.mode must be one of ${[...STAGE_ONE_INITIALIZATION_MODES].join(", ")}`);
  }
  if (requireExplicitOptimizer && present && init.optimizer === undefined) {
    throw new Error('initialization.optimizer must be explicitly "reset": no optimizer state is saved or reloaded');
  }
  const optimizer = init.optimizer === undefined ? "reset" : requiredText(init.optimizer, "initialization.optimizer", 20);
  if (optimizer !== "reset") {
    throw new Error('initialization.optimizer must be "reset": no optimizer state is saved or reloaded');
  }
  if (mode === "fresh") {
    if (init.parent !== undefined && init.parent !== null) {
      throw new Error('initialization.parent is only permitted when initialization.mode is "parent"');
    }
    return { mode: "fresh", optimizer: "reset", parent: null };
  }
  const parent = jsonObject(init.parent, "initialization.parent");
  const parentRank = integer(parent.rank, "initialization.parent.rank", 1, 512);
  if (rank !== undefined && parentRank !== rank) {
    throw new Error(`initialization.parent.rank ${parentRank} must equal the child adapter rank ${rank}`);
  }
  // The trainer MUST PeftModel.from_pretrained(..., is_trainable=True) this adapter, never
  // get_peft_model a fresh one or stack a second adapter over it. These flags default to true
  // but, when present in a serialized contract, are enforced so a rehashed contract cannot
  // relax them to a fresh/frozen/stacked load while keeping parent mode.
  if (parent.loadTrainable !== undefined && parent.loadTrainable !== true) {
    throw new Error("initialization.parent.loadTrainable must be true: the parent adapter is loaded trainably, never frozen or fresh");
  }
  if (parent.stackingForbidden !== undefined && parent.stackingForbidden !== true) {
    throw new Error("initialization.parent.stackingForbidden must be true: the trainer must not stack a second adapter over the parent");
  }
  return {
    mode: "parent",
    optimizer: "reset",
    parent: {
      adapterUri: s3Uri(parent.adapterUri, "initialization.parent.adapterUri"),
      parentContractId: requiredId(parent.parentContractId, "initialization.parent.parentContractId"),
      adapterConfigSha256: sha256Hex(parent.adapterConfigSha256, "initialization.parent.adapterConfigSha256"),
      adapterWeightsSha256: sha256Hex(parent.adapterWeightsSha256, "initialization.parent.adapterWeightsSha256"),
      adapterWeightsBytes: integer(parent.adapterWeightsBytes, "initialization.parent.adapterWeightsBytes", 1, Number.MAX_SAFE_INTEGER),
      rank: parentRank,
      loadTrainable: true,
      stackingForbidden: true
    }
  };
}

// The five observed-evidence exit criteria a parent-continuation contract must carry so the
// trainer proves the parent actually loaded and then actually moved (child != base alone would
// pass even with zero updates). Enforced on the serialized contract, not only at construction.
const PARENT_PROOF_EXIT_CRITERIA = [
  "loadedParentTensorEqualityRequiredBeforeFirstStep",
  "childAdapterMustDifferFromParentProbe",
  "updateStepCountMustBeRecorded",
  "parentAndChildTensorDigestsRecorded",
  "parentFileShaAndLoadedTensorDigestAreDistinctIdentities"
];

function sha256Hex(value, label) {
  const text = requiredText(value, label, 64).toLowerCase();
  if (!SHA256.test(text)) throw new Error(`${label} must be a 64-character SHA-256 hex digest`);
  return text;
}

function fileReference(file) {
  return { path: file.path, sha256: file.sha256, rows: file.rows };
}

function baseReference(checkpoint) {
  return {
    repository: checkpoint.repository,
    revision: checkpoint.revision,
    checkpointDigest: digestResearchValue(checkpoint),
    checkpointBytes: checkpoint.checkpointBytes,
    parameterCount: checkpoint.parameterCount,
    architecture: checkpoint.architecture,
    expectedShardDigests: checkpoint.shards.map(({ path, sha256, bytes }) => ({ path, sha256, bytes }))
  };
}

function validateStageOneDataset(input, plan) {
  const manifest = jsonObject(input, "dataset manifest");
  if (manifest.schema !== "amos.native-qwen-dataset" || manifest.version !== 1 || manifest.status !== "qualified") {
    throw new Error("stage-one dataset manifest must be qualified AMOS-native data");
  }
  if (manifest.planId !== plan.id || manifest.baseModel !== plan.base.model) {
    throw new Error("stage-one dataset does not match the adapter training plan");
  }
  const claimedDigest = manifest.digest;
  delete manifest.digest;
  if (!SHA256.test(String(claimedDigest || "")) || digestResearchValue(manifest) !== claimedDigest) {
    throw new Error("stage-one dataset manifest digest does not match its contents");
  }
  if (manifest.blockers?.length !== 0) throw new Error("stage-one dataset cannot contain qualification blockers");
  const minimums = {
    trainingExamples: plan.data.minimumTrainingEpisodes,
    validationExamples: plan.data.minimumValidationEpisodes,
    holdoutExamples: plan.data.minimumHoldoutEpisodes,
    taskFamilies: plan.data.minimumTaskFamilies
  };
  for (const [key, minimum] of Object.entries(minimums)) {
    if (!Number.isInteger(manifest.counts?.[key]) || manifest.counts[key] < minimum) {
      throw new Error(`stage-one dataset ${key} must be at least ${minimum}`);
    }
  }
  for (const key of REQUIRED_SAFEGUARDS) {
    if (
      key === "sourceSplitsDisjointByMissionFamily" &&
      manifest.splitUnit === "within-family" &&
      manifest.safeguards?.sourceSplitsDisjointByEpisode === true
    ) {
      continue;
    }
    if (manifest.safeguards?.[key] !== true) throw new Error(`stage-one dataset safeguard ${key} must be true`);
  }
  for (const [name, countKey] of [["trainingSft", "trainingExamples"], ["validationSft", "validationExamples"], ["holdoutSft", "holdoutExamples"]]) {
    const file = manifest.files?.[name];
    if (!file || file.rows !== manifest.counts[countKey] || !SHA256.test(String(file.sha256 || ""))) {
      throw new Error(`stage-one dataset file ${name} is invalid`);
    }
  }
  return { ...manifest, digest: claimedDigest };
}

function positiveNumber(value, label, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < minimum || number > maximum) {
    throw new Error(`${label} must be a number from ${minimum} to ${maximum}`);
  }
  return number;
}

function boundedNumber(value, label, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < minimum || number > maximum) {
    throw new Error(`${label} must be a number from ${minimum} to ${maximum}`);
  }
  return number;
}

export function validateQwenAdapterStageZeroContract(input) {
  const contract = jsonObject(input, "training contract");
  if (contract.schema !== QWEN_ADAPTER_TRAINING_CONTRACT_SCHEMA) {
    throw new Error(`training contract.schema must be ${QWEN_ADAPTER_TRAINING_CONTRACT_SCHEMA}`);
  }
  if (contract.version !== QWEN_ADAPTER_TRAINING_CONTRACT_VERSION) {
    throw new Error(`training contract.version must be ${QWEN_ADAPTER_TRAINING_CONTRACT_VERSION}`);
  }
  const digest = contract.digest;
  delete contract.digest;
  if (!SHA256.test(String(digest || "")) || digestResearchValue(contract) !== digest) {
    throw new Error("training contract digest does not match its contents");
  }
  if (contract.purpose !== "pipeline-and-lineage-proof" ||
      contract.qualityClaimAllowed !== false || contract.promotionAllowed !== false) {
    throw new Error("stage-zero contract cannot make a quality or promotion claim");
  }
  immutableImage(contract.source?.trainerImageUri, "training contract source image");
  gitSha(contract.source?.revision, "training contract source revision");
  s3Uri(contract.dataset?.uri, "training contract dataset URI");
  s3Uri(contract.execution?.outputUri, "training contract output URI");
  if (contract.recipe?.stage !== 0 || contract.recipe?.method !== "qlora-micro-overfit") {
    throw new Error("training contract must remain the stage-zero QLoRA micro-overfit proof");
  }
  assertSupportedModelClass(contract);
  if (contract.recipe?.optimization?.loss !== "assistant-tokens-only") {
    throw new Error("stage-zero training must mask every non-assistant target token");
  }
  if (contract.recipe?.includeVisionTowerInAdapter !== false) {
    throw new Error("the text-only stage-zero adapter cannot target the vision tower");
  }
  if (contract.execution?.liveInferenceEndpointMutable !== false ||
      contract.execution?.disposableTrainer !== true) {
    throw new Error("stage-zero training must be isolated from the live inference endpoint");
  }
  if (contract.execution?.torchNativeJitDisabled !== true) {
    throw new Error("stage-zero training must pin the compiler-free PyTorch eager path");
  }
  return { ...contract, digest };
}

export function validateCheckpoint(input, plan = null) {
  const checkpoint = jsonObject(input, "checkpoint");
  if (checkpoint.schema !== "amos.pinned-upstream-checkpoint" || checkpoint.version !== 1) {
    throw new Error("Unsupported pinned upstream checkpoint manifest");
  }
  const repository = requiredText(checkpoint.repository, "checkpoint.repository", 500);
  if (plan && repository !== plan.base.trainingRepository) {
    throw new Error("checkpoint repository does not match the adapter training plan");
  }
  const revision = gitSha(checkpoint.revision, "checkpoint.revision");
  if (checkpoint.license !== "apache-2.0") {
    throw new Error("stage-zero checkpoint must retain the upstream Apache-2.0 license");
  }
  const pinnedLines = {
    "Qwen/Qwen3.8-27B": { architecture: "Qwen3_5ForConditionalGeneration", modelType: "qwen3_5", shards: 18 },
    "Qwen/Qwen4-35B-A3B": { architecture: "Qwen4MoeForConditionalGeneration", modelType: "qwen4_moe", shards: 33 }
  };
  const pinned = Object.values(pinnedLines).find(({ architecture }) => architecture === checkpoint.architecture);
  if (!pinned || checkpoint.modelType !== pinned.modelType) {
    throw new Error("checkpoint architecture does not match a supported pinned upstream line");
  }
  const shards = array(checkpoint.shards, "checkpoint.shards");
  if (shards.length !== pinned.shards) {
    throw new Error(`checkpoint must contain exactly ${pinned.shards} weight shards`);
  }
  const normalizedShards = shards.map((shard, index) => {
    const value = jsonObject(shard, `checkpoint.shards[${index}]`);
    const expectedPath = `model-${String(index + 1).padStart(5, "0")}-of-${String(pinned.shards).padStart(5, "0")}.safetensors`;
    if (value.path !== expectedPath) throw new Error(`Unexpected checkpoint shard: ${value.path}`);
    if (!SHA256.test(String(value.sha256 || ""))) {
      throw new Error(`checkpoint shard ${value.path} requires an LFS SHA-256 object id`);
    }
    return {
      path: value.path,
      sha256: value.sha256,
      bytes: integer(value.bytes, `${value.path}.bytes`, 1, Number.MAX_SAFE_INTEGER)
    };
  });
  const checkpointBytes = integer(
    checkpoint.checkpointBytes,
    "checkpoint.checkpointBytes",
    1,
    Number.MAX_SAFE_INTEGER
  );
  if (normalizedShards.reduce((total, shard) => total + shard.bytes, 0) !== checkpointBytes) {
    throw new Error("checkpointBytes does not match the sum of pinned shard sizes");
  }
  return {
    ...checkpoint,
    repository,
    revision,
    checkpointBytes,
    parameterCount: integer(
      checkpoint.parameterCount,
      "checkpoint.parameterCount",
      1,
      Number.MAX_SAFE_INTEGER
    ),
    shards: normalizedShards
  };
}

function validatePlan(input) {
  const plan = jsonObject(input, "adapter training plan");
  if (plan.schema !== "amos.swarm-substrate-adapter-training" || plan.version !== 1) {
    throw new Error("Unsupported adapter training plan");
  }
  const supportedRepositories = ["Qwen/Qwen3.8-27B", "Qwen/Qwen4-35B-A3B"];
  if (!supportedRepositories.includes(plan.base?.trainingRepository) ||
      plan.base?.trainingMethod !== "qlora" ||
      plan.base?.trainFromCanonicalCheckpointRatherThanInferenceQuantization !== true) {
    throw new Error("adapter plan must train QLoRA from a supported canonical checkpoint");
  }
  const stageZero = plan.trainingLadder?.find(({ stage }) => stage === 0);
  if (!stageZero || stageZero.id !== "pipeline-and-lineage-proof" ||
      stageZero.method !== "qlora-micro-overfit" || stageZero.examples !== 64) {
    throw new Error("adapter plan stage zero must remain the 64-example pipeline proof");
  }
  if (plan.cloudExecution?.trainingEndpointIsDisposable !== true ||
      plan.cloudExecution?.liveInferenceEndpointIsImmutable !== true) {
    throw new Error("adapter plan must isolate disposable training from live inference");
  }
  return plan;
}

function validateStageZeroDataset(input, plan) {
  const manifest = jsonObject(input, "dataset manifest");
  if (manifest.schema !== "amos.native-qwen-dataset" || manifest.version !== 1 ||
      manifest.status !== "qualified") {
    throw new Error("stage-zero dataset manifest must be qualified AMOS-native data");
  }
  if (manifest.planId !== plan.id || manifest.baseModel !== plan.base.model) {
    throw new Error("stage-zero dataset does not match the adapter training plan");
  }
  const claimedDigest = manifest.digest;
  delete manifest.digest;
  if (!SHA256.test(String(claimedDigest || "")) || digestResearchValue(manifest) !== claimedDigest) {
    throw new Error("stage-zero dataset manifest digest does not match its contents");
  }
  const expectedCounts = {
    trainingExamples: 64,
    validationExamples: 16,
    holdoutExamples: 48
  };
  for (const [key, expected] of Object.entries(expectedCounts)) {
    if (manifest.counts?.[key] !== expected) {
      throw new Error(`stage-zero dataset ${key} must equal ${expected}`);
    }
  }
  if (manifest.blockers?.length !== 0) {
    throw new Error("stage-zero dataset cannot contain qualification blockers");
  }
  for (const key of REQUIRED_SAFEGUARDS) {
    if (
      key === "sourceSplitsDisjointByMissionFamily" &&
      manifest.splitUnit === "within-family" &&
      manifest.safeguards?.sourceSplitsDisjointByEpisode === true
    ) {
      continue;
    }
    if (manifest.safeguards?.[key] !== true) {
      throw new Error(`stage-zero dataset safeguard ${key} must be true`);
    }
  }
  for (const [name, rows] of [
    ["trainingSft", 64],
    ["validationSft", 16],
    ["holdoutSft", 48]
  ]) {
    const file = manifest.files?.[name];
    if (!file || file.rows !== rows || !SHA256.test(String(file.sha256 || ""))) {
      throw new Error(`stage-zero dataset file ${name} is invalid`);
    }
  }
  return { ...manifest, digest: claimedDigest };
}

function jsonObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return structuredClone(value);
}

function array(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return structuredClone(value);
}

function requiredId(value, label) {
  const id = requiredText(value, label, 200);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new Error(`${label} contains unsupported characters`);
  }
  return id;
}

function requiredText(value, label, maximum) {
  const text = String(value ?? "").trim();
  if (!text) throw new Error(`${label} is required`);
  if (text.length > maximum) throw new Error(`${label} exceeds ${maximum} characters`);
  return text;
}

function gitSha(value, label) {
  const sha = String(value || "");
  if (!GIT_SHA.test(sha)) throw new Error(`${label} must be a full lowercase Git SHA`);
  return sha;
}

function immutableImage(value, label) {
  const image = requiredText(value, label, 2_000);
  if (!IMMUTABLE_IMAGE.test(image)) throw new Error(`${label} must end in @sha256:<digest>`);
  return image;
}

function s3Uri(value, label) {
  const uri = requiredText(value, label, 2_000);
  if (!S3_URI.test(uri) || uri.includes("..")) throw new Error(`${label} must be a bounded s3:// URI`);
  return uri.replace(/\/$/, "");
}

function integer(value, label, minimum, maximum) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${label} must be an integer from ${minimum} to ${maximum}`);
  }
  return number;
}
