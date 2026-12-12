import { createHash } from "node:crypto";
import { mkdir, open, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { digestResearchValue } from "./experimentProtocol.js";

export const AMOS_SYSTEM_TRAINING_EXAMPLE_SCHEMA = "amos.system-training-example";
export const AMOS_NATIVE_DATASET_SCHEMA = "amos.native-qwen-dataset";
export const AMOS_NATIVE_DATASET_VERSION = 1;

export const SYNTHETIC_CURRICULUM_TREATMENT_IDS = new Set([
  "amos-native-stage0-curriculum-v1",
  "amos-native-stage1-curriculum-v1",
  "amos-native-stage1-curriculum-v1-repair",
  "amos-native-stage1-implicit-curriculum-v1",
  "amos-native-stage1-implicit-curriculum-v1-repair",
  "amos-native-stage1-repair-curriculum-v1",
  "amos-native-stage1-coding-curriculum-v1",
  "amos-native-stage1-coding-curriculum-v1-repair",
  "amos-native-stage1-general-math-curriculum-v1",
  "amos-native-stage1-general-math-curriculum-v1-repair",
  "amos-native-stage1-composed-workflow-curriculum-v1",
  "amos-native-stage1-composed-workflow-curriculum-v1-repair",
  "amos-native-stage1-composed-workflow-implicit-curriculum-v1",
  "amos-native-stage1-composed-workflow-implicit-curriculum-v1-repair",
  "amos-native-harvested-pairs-v1",
  "amos-native-on-policy-coding-math-harvest-v1",
  "amos-owned-qwen-swarm-curriculum-v1",
  "terminal-bench-holographic-swarm-v1"
]);

export const SYNTHETIC_CURRICULUM_TASK_SOURCES = new Set([
  "amos-owned-deterministic-curriculum",
  "amos-owned-generated-curriculum",
  "amos-owned-mission-curriculum",
  "amos-curriculum",
  "amos-curriculum-grading",
  "amos-phase-probe"
]);

/**
 * True only for genuine internal or customer operational episodes (Platform
 * Missions, amosd CompanyBrain traces, micro-business verified operations),
 * never for synthetic curriculum or sleep-cycle curriculum-grading harvests
 * even when they carry `sourceClass: "internal-authorized"`.
 */
export function isRealBusinessEpisode(episode) {
  const sourceClass = episode?.dataPolicy?.sourceClass;
  if (sourceClass !== "internal-authorized" && sourceClass !== "customer-authorized") {
    return false;
  }
  const treatmentId = String(episode?.treatmentId || "");
  if (SYNTHETIC_CURRICULUM_TREATMENT_IDS.has(treatmentId) || treatmentId.startsWith("harbor-")) {
    return false;
  }
  const taskSource = String(episode?.task?.source || "");
  if (SYNTHETIC_CURRICULUM_TASK_SOURCES.has(taskSource)) {
    return false;
  }
  return true;
}

const TARGET_KINDS = new Set([
  "tool-call",
  "retrieved-tool-call",
  "typed-artifact",
  "recovery-transition",
  "approval-boundary",
  "state-transition",
  "verified-synthesis"
]);

export function createAmosSystemTrainingExample(input) {
  const source = jsonObject(input, "training example");
  // A native tool-trace, when present, adds MASKED intermediate turns (a failed call, its error, a
  // tool result) between the user prompt and the final supervised assistant target, plus the tool
  // schema passed to the pinned chat template. Absent, the example stays the three-message shape and
  // keeps its previous digest byte-for-byte (the key is only added when a trace is supplied).
  const exampleInput = {
    system: requiredText(source.input?.system, "training example.input.system", 100_000),
    user: requiredText(source.input?.user, "training example.input.user", 100_000)
  };
  const toolTrace = normalizeToolTrace(source.input?.toolTrace);
  const contextTurns = normalizeDialogueContextTurns(source.input?.contextTurns, Boolean(toolTrace));
  if (toolTrace) exampleInput.toolTrace = toolTrace;
  if (contextTurns) exampleInput.contextTurns = contextTurns;
  const example = {
    schema: AMOS_SYSTEM_TRAINING_EXAMPLE_SCHEMA,
    version: AMOS_NATIVE_DATASET_VERSION,
    id: requiredId(source.id, "training example.id"),
    sourceEpisodeId: requiredId(
      source.sourceEpisodeId,
      "training example.sourceEpisodeId"
    ),
    taskFamily: requiredId(source.taskFamily, "training example.taskFamily"),
    role: requiredId(source.role, "training example.role"),
    input: exampleInput,
    target: normalizeTarget(source.target, Boolean(toolTrace)),
    correction: normalizeCorrection(source.correction),
    safeguards: normalizeSafeguards(source.safeguards)
  };
  return { ...example, digest: digestResearchValue(example) };
}

export function validateAmosSystemTrainingExample(input) {
  const candidate = jsonObject(input, "training example");
  const expected = createAmosSystemTrainingExample(candidate);
  if (candidate.schema !== AMOS_SYSTEM_TRAINING_EXAMPLE_SCHEMA) {
    throw new Error(`training example.schema must be ${AMOS_SYSTEM_TRAINING_EXAMPLE_SCHEMA}`);
  }
  if (candidate.version !== AMOS_NATIVE_DATASET_VERSION) {
    throw new Error(`training example.version must be ${AMOS_NATIVE_DATASET_VERSION}`);
  }
  if (candidate.digest !== expected.digest) {
    throw new Error("AMOS system training example digest does not match its contents");
  }
  return expected;
}

export async function compileAmosNativeTrainingDataset({
  store,
  plan,
  minimums = null,
  excludeTreatmentIds = [],
  splitStrategy = "mission-family",
  realEpisodeUpsample = 1,
  syntheticCapPerFamily = null,
  maxSequenceTokens = null,
  prioritizeMistakeRepairs = true
}) {
  if (!store || typeof store.listEpisodes !== "function" || typeof store.readBlob !== "function") {
    throw new Error("An open swarm learning store is required");
  }
  if (!["mission-family", "within-family"].includes(splitStrategy)) {
    throw new Error(`Unsupported splitStrategy: ${splitStrategy}`);
  }
  if (!Number.isInteger(realEpisodeUpsample) || realEpisodeUpsample < 1 || realEpisodeUpsample > 16) {
    throw new Error("realEpisodeUpsample must be an integer from 1 to 16");
  }
  if (syntheticCapPerFamily !== null && (!Number.isInteger(syntheticCapPerFamily) || syntheticCapPerFamily < 1 || syntheticCapPerFamily > 100_000)) {
    throw new Error("syntheticCapPerFamily must be null or an integer from 1 to 100000");
  }
  if (maxSequenceTokens !== null && (!Number.isInteger(maxSequenceTokens) || maxSequenceTokens < 512 || maxSequenceTokens > 32_768)) {
    throw new Error("maxSequenceTokens must be null or an integer from 512 to 32768");
  }
  const trainingPlan = normalizePlan(plan, minimums);
  const excluded = new Set(Array.isArray(excludeTreatmentIds) ? excludeTreatmentIds.map(String) : []);
  const episodes = (await store.listEpisodes())
    .filter((episode) => !excluded.has(episode.treatmentId))
    .filter((episode) => episode.trainingEligibility.eligible)
    .filter((episode) => episode.dataPolicy.trainingApproved)
    .filter((episode) => episode.dataPolicy.permittedUses.includes("training"))
    .sort((left, right) => left.id.localeCompare(right.id));

  const examples = [];
  const sourceEpisodes = new Map();
  // Whether each example's source permits it into an evaluation split (validation/holdout). Carried
  // by example digest so mission-family split assignment can keep development/training-only and
  // eval-excluded sources OUT of the held-out files, not merely flagged in the manifest.
  const evaluationEligibleByDigest = new Map();
  const realBusinessByDigest = new Map();
  for (const episode of episodes) {
    const references = episode.traces
      .filter(({ kind, status, digest }) =>
        kind === "amos-system-training-example" && status === "collected" && digest
      )
      .sort((left, right) => left.digest.localeCompare(right.digest));
    const eligible = evaluationEligible(episode);
    const isRealBusiness = isRealBusinessEpisode(episode);
    for (const reference of references) {
      const parsed = JSON.parse((await store.readBlob(reference.digest)).toString("utf8"));
      const example = validateAmosSystemTrainingExample(parsed);
      if (example.sourceEpisodeId !== episode.id) {
        throw new Error(
          `Training example ${example.id} belongs to ${example.sourceEpisodeId}, not ${episode.id}`
        );
      }
      examples.push(example);
      sourceEpisodes.set(episode.digest, episode);
      // Fail closed: if the same content is seen from several sources, one ineligible source wins.
      const prior = evaluationEligibleByDigest.get(example.digest);
      evaluationEligibleByDigest.set(example.digest, prior === undefined ? eligible : prior && eligible);
      realBusinessByDigest.set(example.digest, Boolean(realBusinessByDigest.get(example.digest) || isRealBusiness));
    }
  }

  const allUniqueExamples = deduplicateExamples(examples);
  let skippedOversizedExamples = 0;
  const uniqueExamples =
    maxSequenceTokens === null
      ? allUniqueExamples
      : allUniqueExamples.filter((example) => {
          const fits = estimateExampleMaxSequenceTokens(example) <= maxSequenceTokens;
          if (!fits) skippedOversizedExamples += 1;
          return fits;
        });
  const baseSplits = splitStrategy === "within-family"
    ? splitWithinFamily(uniqueExamples, evaluationEligibleByDigest)
    : splitByMissionFamily(uniqueExamples, evaluationEligibleByDigest);
  const cappedSplits = applySyntheticCapPerFamily(
    baseSplits,
    realBusinessByDigest,
    syntheticCapPerFamily,
    prioritizeMistakeRepairs
  );
  const splits = applyRealEpisodeUpsampling(cappedSplits, realBusinessByDigest, realEpisodeUpsample);
  const files = buildDatasetFiles(splits);
  const realBusinessTrainingExamples = splits.training.filter((ex) => realBusinessByDigest.get(ex.digest)).length;
  const counts = {
    episodes: sourceEpisodes.size,
    publicBenchmarkEpisodes: [...sourceEpisodes.values()]
      .filter((episode) => episode.dataPolicy.sourceClass === "public-benchmark").length,
    taskFamilies: new Set(uniqueExamples.map(({ taskFamily }) => taskFamily)).size,
    examples: uniqueExamples.length,
    trainingExamples: splits.training.length,
    validationExamples: splits.validation.length,
    holdoutExamples: splits.holdout.length,
    preferencePairs: uniqueExamples.filter(({ correction }) => correction !== null).length,
    ...(splitStrategy !== "mission-family" || realEpisodeUpsample > 1 || syntheticCapPerFamily !== null || skippedOversizedExamples > 0
      ? {
          realBusinessTrainingExamples,
          syntheticTrainingExamples: splits.training.length - realBusinessTrainingExamples,
          realEpisodeUpsample,
          ...(syntheticCapPerFamily !== null ? { syntheticCapPerFamily } : {}),
          ...(skippedOversizedExamples > 0 ? { skippedOversizedExamples, maxSequenceTokens } : {})
        }
      : {})
  };
  const blockers = qualificationBlockers(counts, trainingPlan.minimums);
  const manifestBase = {
    schema: AMOS_NATIVE_DATASET_SCHEMA,
    version: AMOS_NATIVE_DATASET_VERSION,
    planId: trainingPlan.id,
    status: blockers.length === 0 ? "qualified" : "blocked",
    baseModel: trainingPlan.baseModel,
    sourceEpisodeDigests: [...sourceEpisodes.keys()].sort(),
    sourceExampleDigests: uniqueExamples.map(({ digest }) => digest).sort(),
    counts,
    minimums: trainingPlan.minimums,
    blockers,
    evaluationExclusions: [...new Set([...sourceEpisodes.values()].flatMap((episode) =>
      episode.dataPolicy.contaminationTags.filter((tag) => tag.startsWith("exclude-eval:"))
    ))].sort(),
    splitUnit: splitStrategy,
    files: Object.fromEntries(Object.entries(files).map(([name, file]) => [name, {
      path: file.path,
      sha256: file.sha256,
      rows: file.rows
    }])),
    safeguards: {
      publicBenchmarksExcluded: counts.publicBenchmarkEpisodes === 0,
      publicBenchmarkTrainingRequiresTaskLevelLicense: true,
      publicBenchmarkEvaluationReuseForbidden: true,
      trainingApprovalRequired: true,
      hiddenReasoningExcluded: true,
      credentialsExcluded: true,
      tenantFactsExcluded: true,
      sourceSplitsDisjointByMissionFamily: splitStrategy === "mission-family",
      ...(splitStrategy === "within-family" ? { sourceSplitsDisjointByEpisode: true } : {})
    }
  };
  const manifest = { ...manifestBase, digest: digestResearchValue(manifestBase) };
  return {
    ready: blockers.length === 0,
    manifest,
    contents: Object.fromEntries(
      Object.entries(files).map(([name, file]) => [name, file.contents])
    )
  };
}

export async function writeAmosNativeTrainingDataset(outputPath, dataset) {
  if (!dataset?.ready) throw new Error("An unqualified AMOS-native dataset cannot be written");
  const output = resolve(outputPath);
  await mkdir(output, { recursive: true, mode: 0o700 });
  for (const [name, contents] of Object.entries(dataset.contents)) {
    const expected = dataset.manifest.files[name];
    if (!expected || sha256(contents) !== expected.sha256) {
      throw new Error(`Dataset file ${name} does not match its manifest`);
    }
    await writeImmutable(join(output, expected.path), contents);
  }
  await writeImmutable(
    join(output, "dataset-manifest.json"),
    `${JSON.stringify(dataset.manifest, null, 2)}\n`
  );
  const stored = JSON.parse(await readFile(join(output, "dataset-manifest.json"), "utf8"));
  if (stored.digest !== dataset.manifest.digest) {
    throw new Error("Stored AMOS-native dataset manifest failed verification");
  }
  return { output, manifest: stored };
}

const TOOL_TRACE_ROLES = new Set(["user", "assistant", "tool"]);

// A single tool_call, preserving the native transcript shape. OpenAI string arguments are parsed
// into an object so the pinned chat template renders them (a raw string throws in the template).
function normalizeToolCall(call, label) {
  const record = jsonObject(call, label);
  const fn = jsonObject(record.function, `${label}.function`);
  let args = fn.arguments;
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { throw new Error(`${label}.function.arguments is not valid JSON`); }
  }
  const normalized = {
    function: {
      name: requiredId(fn.name, `${label}.function.name`),
      arguments: jsonObject(args, `${label}.function.arguments`)
    }
  };
  if (record.id !== undefined) normalized.id = requiredId(record.id, `${label}.id`);
  if (record.type !== undefined) normalized.type = enumValue(record.type, new Set(["function"]), `${label}.type`);
  return normalized;
}

// A masked context turn, preserving the native message shape (content may be null on an assistant
// tool_call turn; tool turns carry tool_call_id). We never flatten into an invented training dialect.
function normalizeContextTurn(turn, index) {
  const label = `training example.input.toolTrace.contextTurns[${index}]`;
  const message = jsonObject(turn, label);
  const role = enumValue(message.role, TOOL_TRACE_ROLES, `${label}.role`);
  const normalized = { role };
  const hasToolCalls = message.tool_calls !== undefined;
  if (message.content === null) {
    if (role !== "assistant" || !hasToolCalls) throw new Error(`${label}.content may be null only on an assistant tool_calls turn`);
    normalized.content = null;
  } else {
    normalized.content = requiredText(message.content, `${label}.content`, 100_000);
  }
  if (hasToolCalls) {
    if (role !== "assistant") throw new Error(`${label}.tool_calls is only valid on an assistant turn`);
    if (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0) throw new Error(`${label}.tool_calls must be a non-empty array`);
    normalized.tool_calls = message.tool_calls.map((call, i) => normalizeToolCall(call, `${label}.tool_calls[${i}]`));
  }
  if (message.tool_call_id !== undefined) {
    if (role !== "tool") throw new Error(`${label}.tool_call_id is only valid on a tool turn`);
    normalized.tool_call_id = requiredId(message.tool_call_id, `${label}.tool_call_id`);
  }
  return normalized;
}

function normalizeToolCalls(input, label) {
  if (!Array.isArray(input) || input.length === 0) throw new Error(`${label} must be a non-empty array`);
  return input.map((call, index) => normalizeToolCall(call, `${label}[${index}]`));
}

// A supervised final assistant target: either text content, or a structured tool_calls message (a
// corrected/first tool call, content null). A text target keeps its {kind, content} shape byte-for-byte.
function normalizeTarget(input, hasToolTrace) {
  const target = jsonObject(input, "training example.target");
  const kind = enumValue(target.kind, TARGET_KINDS, "training example.target.kind");
  if (target.toolCalls !== undefined) {
    if (!hasToolTrace) throw new Error("training example.target.toolCalls requires an input.toolTrace tool schema");
    const content = target.content == null ? null : requiredText(target.content, "training example.target.content", 100_000);
    return { kind, content, toolCalls: normalizeToolCalls(target.toolCalls, "training example.target.toolCalls") };
  }
  return { kind, content: requiredText(target.content, "training example.target.content", 100_000) };
}

function normalizeDialogueContextTurns(input, hasToolTrace) {
  if (input === null || input === undefined) return null;
  if (hasToolTrace) {
    throw new Error("training example.input.contextTurns cannot be combined with input.toolTrace");
  }
  if (!Array.isArray(input) || input.length === 0) {
    throw new Error("training example.input.contextTurns must be a non-empty array");
  }
  const turns = input.map((turn, index) => {
    const label = `training example.input.contextTurns[${index}]`;
    const message = jsonObject(turn, label);
    const role = enumValue(message.role, new Set(["user", "assistant"]), `${label}.role`);
    if (message.tool_calls !== undefined || message.tool_call_id !== undefined) {
      throw new Error(`${label} cannot carry tool_calls without input.toolTrace`);
    }
    return {
      role,
      content: requiredText(message.content, `${label}.content`, 100_000)
    };
  });
  if (turns.at(-1).role === "assistant") {
    throw new Error("training example.input.contextTurns must not end with an assistant turn");
  }
  return turns;
}

function normalizeToolTrace(input) {
  if (input === null || input === undefined) return null;
  const trace = jsonObject(input, "training example.input.toolTrace");
  // Context turns may be empty for a first-call example (the tool call is the target with no prior turns).
  if (!Array.isArray(trace.contextTurns)) {
    throw new Error("training example.input.toolTrace.contextTurns must be an array");
  }
  const contextTurns = trace.contextTurns.map((turn, index) => normalizeContextTurn(turn, index));
  if (contextTurns.length > 0 && contextTurns.at(-1).role === "assistant") {
    // The single supervised decision is the target; a trailing assistant context turn is ambiguous.
    throw new Error("training example.input.toolTrace.contextTurns must not end with an assistant turn");
  }
  if (!Array.isArray(trace.tools) || trace.tools.length === 0) {
    throw new Error("training example.input.toolTrace.tools must be a non-empty array");
  }
  const tools = trace.tools.map((tool, index) => normalizeServingTool(tool, `training example.input.toolTrace.tools[${index}]`));
  return { contextTurns, tools };
}

// Rebuild each tool in the frozen serving_tools v2 order — {type:"function", function:{name,
// description, parameters}} — so the row the trainer tokenizes matches what the served model saw.
// (The train_stage0 encoder passes row.tools to the pinned chat template verbatim.)
function normalizeServingTool(tool, label) {
  const record = jsonObject(tool, label);
  if (record.type !== "function") throw new Error(`${label}.type must be "function"`);
  const fn = jsonObject(record.function, `${label}.function`);
  return {
    type: "function",
    function: {
      name: requiredId(fn.name, `${label}.function.name`),
      description: requiredText(fn.description, `${label}.function.description`, 20_000),
      parameters: jsonObject(fn.parameters, `${label}.function.parameters`)
    }
  };
}

function normalizeCorrection(input) {
  if (input === null || input === undefined) return null;
  const correction = jsonObject(input, "training example.correction");
  return {
    rejectedContent: requiredText(
      correction.rejectedContent,
      "training example.correction.rejectedContent",
      100_000
    ),
    verifierSignal: requiredText(
      correction.verifierSignal,
      "training example.correction.verifierSignal",
      20_000
    )
  };
}

function normalizeSafeguards(input) {
  const safeguards = jsonObject(input, "training example.safeguards");
  const normalized = {
    credentialsRemoved: safeguards.credentialsRemoved === true,
    tenantFactsRemoved: safeguards.tenantFactsRemoved === true,
    hiddenReasoningExcluded: safeguards.hiddenReasoningExcluded === true,
    independentVerifierSelected: safeguards.independentVerifierSelected === true,
    licensedForTraining: safeguards.licensedForTraining === true
  };
  for (const [key, value] of Object.entries(normalized)) {
    if (!value) throw new Error(`training example.safeguards.${key} must be true`);
  }
  return normalized;
}

function normalizePlan(plan, overrides) {
  const value = jsonObject(plan, "adapter training plan");
  if (value.schema !== "amos.swarm-substrate-adapter-training") {
    throw new Error("Unsupported AMOS-native adapter training plan");
  }
  const planMinimums = {
    trainingExamples: boundedInteger(
      value.data?.minimumTrainingEpisodes,
      "minimumTrainingEpisodes"
    ),
    validationExamples: boundedInteger(
      value.data?.minimumValidationEpisodes,
      "minimumValidationEpisodes"
    ),
    holdoutExamples: boundedInteger(
      value.data?.minimumHoldoutEpisodes,
      "minimumHoldoutEpisodes"
    ),
    taskFamilies: boundedInteger(value.data?.minimumTaskFamilies, "minimumTaskFamilies")
  };
  const minimumValues = overrides ? { ...planMinimums, ...overrides } : planMinimums;
  for (const [key, value] of Object.entries(minimumValues)) {
    minimumValues[key] = boundedInteger(value, `minimums.${key}`);
  }
  return {
    id: requiredId(value.id, "adapter training plan.id"),
    baseModel: requiredText(value.base?.model, "adapter training plan.base.model", 1_000),
    minimums: minimumValues
  };
}

function deduplicateExamples(examples) {
  const byDigest = new Map();
  const byId = new Map();
  for (const example of examples) {
    if (byId.has(example.id) && byId.get(example.id) !== example.digest) {
      throw new Error(`Training example id ${example.id} has conflicting contents`);
    }
    byId.set(example.id, example.digest);
    byDigest.set(example.digest, example);
  }
  return [...byDigest.values()].sort((left, right) => left.digest.localeCompare(right.digest));
}

// True when an episode's examples may enter an evaluation split. Development-partition sources,
// sources that do not permit evaluation use, and sources tagged exclude-eval are training-only.
function evaluationEligible(episode) {
  const policy = episode?.dataPolicy ?? {};
  if (episode?.partition === "development") return false;
  if (!Array.isArray(policy.permittedUses) || !policy.permittedUses.includes("evaluation")) return false;
  if (Array.isArray(policy.contaminationTags) && policy.contaminationTags.some((tag) => typeof tag === "string" && tag.startsWith("exclude-eval:"))) {
    return false;
  }
  return true;
}

function splitByMissionFamily(examples, evaluationEligibleByDigest = new Map()) {
  const families = new Map();
  for (const example of examples) {
    const family = families.get(example.taskFamily) || [];
    family.push(example);
    families.set(example.taskFamily, family);
  }
  // A mission-family may only enter validation/holdout when EVERY one of its examples comes from an
  // evaluation-eligible source. Any family carrying a development/training-only or eval-excluded
  // example stays entirely in training — this enforces the exclusion before split assignment and
  // preserves family disjointness (a family never spans training and evaluation).
  const evalFamilies = [];
  const trainingOnlyFamilies = [];
  for (const entry of families.entries()) {
    const eligible = entry[1].every((example) => evaluationEligibleByDigest.get(example.digest) !== false);
    (eligible ? evalFamilies : trainingOnlyFamilies).push(entry);
  }
  const ordered = evalFamilies.sort(([left], [right]) => sha256(left).localeCompare(sha256(right)));
  const trainingFamilyCount = ordered.length < 3
    ? ordered.length
    : Math.max(1, Math.floor(ordered.length * 0.6));
  const validationFamilyCount = ordered.length < 3
    ? 0
    : Math.max(1, Math.floor(ordered.length * 0.2));
  const splits = { training: [], validation: [], holdout: [] };
  for (const [, familyExamples] of trainingOnlyFamilies) splits.training.push(...familyExamples);
  for (const [index, [, familyExamples]] of ordered.entries()) {
    const split = index < trainingFamilyCount
      ? "training"
      : index < trainingFamilyCount + validationFamilyCount
        ? "validation"
        : "holdout";
    splits[split].push(...familyExamples);
  }
  for (const values of Object.values(splits)) {
    values.sort((left, right) => left.digest.localeCompare(right.digest));
  }
  // Fail closed: no development/training-only example may ever reach a held-out evaluation file.
  for (const split of ["validation", "holdout"]) {
    for (const example of splits[split]) {
      if (evaluationEligibleByDigest.get(example.digest) === false) {
        throw new Error(`prohibited development/training-only example ${example.id} routed into ${split}`);
      }
    }
  }
  return splits;
}

export function canonicalScenarioRootId(episodeId) {
  return String(episodeId ?? "").trim().replace(/(?:-repair)+$/, "");
}

function splitWithinFamily(examples, evaluationEligibleByDigest = new Map()) {
  const byFamily = new Map();
  for (const example of examples) {
    const list = byFamily.get(example.taskFamily) || [];
    list.push(example);
    byFamily.set(example.taskFamily, list);
  }
  const splits = { training: [], validation: [], holdout: [] };
  for (const [family, familyExamples] of [...byFamily.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    // Union-Find within each family by BOTH canonical root scenario ID (stripping -repair)
    // AND opening user prompt hash so original scenarios, 2-turn verifier-repair variants,
    // and sleep-cycle harvested pairs sharing the same opening user prompt NEVER land on
    // opposite sides of training / validation / holdout.
    const parent = familyExamples.map((_, idx) => idx);
    const find = (x) => {
      let cur = x;
      while (parent[cur] !== cur) {
        parent[cur] = parent[parent[cur]];
        cur = parent[cur];
      }
      return cur;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const firstByRootId = new Map();
    const firstByPromptHash = new Map();
    for (const [idx, ex] of familyExamples.entries()) {
      const rootId = canonicalScenarioRootId(ex.sourceEpisodeId);
      if (firstByRootId.has(rootId)) {
        union(firstByRootId.get(rootId), idx);
      } else {
        firstByRootId.set(rootId, idx);
      }
      const promptHash = sha256(ex.input.user.trim());
      if (firstByPromptHash.has(promptHash)) {
        union(firstByPromptHash.get(promptHash), idx);
      } else {
        firstByPromptHash.set(promptHash, idx);
      }
    }

    const components = new Map();
    for (const [idx, ex] of familyExamples.entries()) {
      const root = find(idx);
      const group = components.get(root) || [];
      group.push(ex);
      components.set(root, group);
    }

    const evalEligibleGroups = [];
    for (const groupExamples of components.values()) {
      const eligible = groupExamples.every((ex) => evaluationEligibleByDigest.get(ex.digest) !== false);
      if (!eligible) {
        splits.training.push(...groupExamples);
      } else {
        const canonicalGroupKey = groupExamples
          .map((ex) => canonicalScenarioRootId(ex.sourceEpisodeId))
          .sort((a, b) => a.localeCompare(b))[0];
        evalEligibleGroups.push([canonicalGroupKey, groupExamples]);
      }
    }

    evalEligibleGroups.sort(([left], [right]) =>
      sha256(`${family}:${left}`).localeCompare(sha256(`${family}:${right}`))
    );
    const total = evalEligibleGroups.length;
    if (total < 3) {
      for (const [, groupExamples] of evalEligibleGroups) splits.training.push(...groupExamples);
      continue;
    }
    const trainCount = Math.max(1, Math.floor(total * 0.7));
    const valCount = Math.max(1, Math.floor(total * 0.15));
    for (const [index, [, groupExamples]] of evalEligibleGroups.entries()) {
      const target = index < trainCount
        ? "training"
        : index < trainCount + valCount
          ? "validation"
          : "holdout";
      splits[target].push(...groupExamples);
    }
  }
  for (const values of Object.values(splits)) {
    values.sort((left, right) => left.digest.localeCompare(right.digest));
  }
  // Fail-closed post-conditions:
  // 1) No training-only example reaches validation/holdout.
  // 2) No canonical scenario root ID or opening user prompt spans across splits within a family.
  const seenRootSplit = new Map();
  const seenPromptSplit = new Map();
  for (const split of ["training", "validation", "holdout"]) {
    for (const example of splits[split]) {
      if ((split === "validation" || split === "holdout") && evaluationEligibleByDigest.get(example.digest) === false) {
        throw new Error(`prohibited development/training-only example ${example.id} routed into ${split}`);
      }
      const rootKey = `${example.taskFamily}::${canonicalScenarioRootId(example.sourceEpisodeId)}`;
      const priorRootSplit = seenRootSplit.get(rootKey);
      if (priorRootSplit && priorRootSplit !== split) {
        throw new Error(`scenario root ${rootKey} leaked across ${priorRootSplit} and ${split}`);
      }
      seenRootSplit.set(rootKey, split);

      const promptKey = `${example.taskFamily}::${sha256(example.input.user.trim())}`;
      const priorPromptSplit = seenPromptSplit.get(promptKey);
      if (priorPromptSplit && priorPromptSplit !== split) {
        throw new Error(`opening user prompt for ${example.id} leaked across ${priorPromptSplit} and ${split}`);
      }
      seenPromptSplit.set(promptKey, split);
    }
  }
  return splits;
}

function mistakePriorityRank(example, prioritizeMistakeRepairs) {
  if (!prioritizeMistakeRepairs) return 0;
  // Rank 0 (highest priority): real on-policy Qwen4 failure -> repair harvested during sleep cycles
  if (example.sourceEpisodeId.startsWith("harvest-") && example.correction !== null) {
    return 0;
  }
  // Rank 1: 2-turn or preference-contrasted correction trajectories
  if (example.correction !== null) {
    return 1;
  }
  // Rank 2: already-mastered 1st-attempt passes without an associated mistake
  return 2;
}

function capSplitSyntheticPerFamily(
  splitExamples,
  realBusinessByDigest,
  capPerFamily,
  prioritizeMistakeRepairs = true
) {
  const realRows = [];
  const syntheticByFamily = new Map();
  for (const example of splitExamples) {
    if (realBusinessByDigest.get(example.digest)) {
      realRows.push(example);
      continue;
    }
    const bucket = syntheticByFamily.get(example.taskFamily) || [];
    bucket.push(example);
    syntheticByFamily.set(example.taskFamily, bucket);
  }
  const selectedSynthetic = [];
  for (const [family, bucket] of [...syntheticByFamily.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    // Stratify across single-turn vs repair and explicit vs implicit buckets so capping never drops diversity,
    // while prioritizing genuine on-policy mistake corrections ahead of already-mastered passes inside each stratum.
    const strata = new Map();
    for (const ex of bucket) {
      const isRepair = Array.isArray(ex.input.contextTurns) && ex.input.contextTurns.length > 0;
      const isImplicit = ex.id.includes("-implicit-") || ex.input.user.includes("per AMOS governance.");
      const key = `${isRepair ? "repair" : "single"}:${isImplicit ? "implicit" : "explicit"}`;
      const list = strata.get(key) || [];
      list.push(ex);
      strata.set(key, list);
    }
    const orderedKeys = [...strata.keys()].sort();
    for (const key of orderedKeys) {
      strata.get(key).sort((l, r) => {
        const rankDiff =
          mistakePriorityRank(l, prioritizeMistakeRepairs) -
          mistakePriorityRank(r, prioritizeMistakeRepairs);
        if (rankDiff !== 0) return rankDiff;
        return sha256(`${family}:${key}:${l.digest}`).localeCompare(
          sha256(`${family}:${key}:${r.digest}`)
        );
      });
    }
    const picked = [];
    let round = 0;
    while (picked.length < capPerFamily) {
      let added = false;
      for (const key of orderedKeys) {
        const list = strata.get(key);
        if (round < list.length && picked.length < capPerFamily) {
          picked.push(list[round]);
          added = true;
        }
      }
      if (!added) break;
      round += 1;
    }
    selectedSynthetic.push(...picked);
  }
  return [...realRows, ...selectedSynthetic].sort((l, r) => l.digest.localeCompare(r.digest));
}

function applySyntheticCapPerFamily(
  splits,
  realBusinessByDigest,
  capPerFamily,
  prioritizeMistakeRepairs = true
) {
  if (capPerFamily === null || capPerFamily === undefined) return splits;
  const evalCapPerFamily = Math.max(8, Math.ceil(capPerFamily * 0.25));
  return {
    ...splits,
    training: capSplitSyntheticPerFamily(
      splits.training,
      realBusinessByDigest,
      capPerFamily,
      prioritizeMistakeRepairs
    ),
    validation: capSplitSyntheticPerFamily(
      splits.validation,
      realBusinessByDigest,
      evalCapPerFamily,
      false
    ),
    holdout: capSplitSyntheticPerFamily(
      splits.holdout,
      realBusinessByDigest,
      evalCapPerFamily,
      false
    )
  };
}

function applyRealEpisodeUpsampling(splits, realBusinessByDigest, factor) {
  if (factor <= 1) return splits;
  const training = [];
  for (const example of splits.training) {
    const copies = realBusinessByDigest.get(example.digest) ? factor : 1;
    for (let i = 0; i < copies; i += 1) training.push(example);
  }
  return { ...splits, training };
}

function buildDatasetFiles(splits) {
  const files = {};
  for (const [split, examples] of Object.entries(splits)) {
    const rows = examples.map(sftRow);
    const contents = jsonLines(rows);
    files[`${split}Sft`] = {
      path: `${split}.sft.jsonl`,
      rows: rows.length,
      contents,
      sha256: sha256(contents)
    };
    const preferenceRows = examples.filter(({ correction }) => correction).map(preferenceRow);
    const preferenceContents = jsonLines(preferenceRows);
    files[`${split}Preference`] = {
      path: `${split}.preference.jsonl`,
      rows: preferenceRows.length,
      contents: preferenceContents,
      sha256: sha256(preferenceContents)
    };
  }
  return files;
}

export function sftRow(example) {
  const toolTrace = example.input.toolTrace ?? null;
  const contextTurns = toolTrace ? toolTrace.contextTurns : (example.input.contextTurns ?? null);
  // A tool-trace or verifier-repair example renders system + user + the masked context turns + the
  // final supervised assistant target; a plain example is byte-identical to before (no tools key).
  // The train_stage0 encoder masks everything before the final assistant.
  const finalAssistant = example.target.toolCalls
    ? { role: "assistant", content: example.target.content ?? null, tool_calls: example.target.toolCalls }
    : { role: "assistant", content: example.target.content };
  const messages = [
    { role: "system", content: example.input.system },
    { role: "user", content: example.input.user },
    ...(contextTurns ? contextTurns.map((turn) => ({ ...turn })) : []),
    finalAssistant
  ];
  const row = {
    messages,
    metadata: {
      exampleId: example.id,
      exampleDigest: example.digest,
      sourceEpisodeId: example.sourceEpisodeId,
      taskFamily: example.taskFamily,
      role: example.role,
      targetKind: example.target.kind
    }
  };
  if (toolTrace) row.tools = toolTrace.tools;
  return row;
}

function preferenceRow(example) {
  const contextTurns = example.input.contextTurns ?? null;
  return {
    prompt: [
      { role: "system", content: example.input.system },
      { role: "user", content: example.input.user },
      ...(contextTurns ? contextTurns.map((turn) => ({ ...turn })) : [])
    ],
    chosen: [{ role: "assistant", content: example.target.content }],
    rejected: [{ role: "assistant", content: example.correction.rejectedContent }],
    metadata: {
      exampleId: example.id,
      exampleDigest: example.digest,
      verifierSignal: example.correction.verifierSignal
    }
  };
}

/**
 * Conservative upper-bound token estimator for Qwen4's chat-templated BPE
 * tokenizer so oversized unified-diff / tool-trace rows are caught on the host
 * before a cloud GPU is ever booted. Calibrated against exact `train_stage0.py`
 * BPE counts (~1.35x safety headroom on dense unified diffs).
 */
export function estimateQwenSequenceTokensUpperBound(messages, tools = null) {
  let tokens = 12;
  if (Array.isArray(tools) && tools.length > 0) {
    const toolsText = JSON.stringify(tools);
    const toolParts = toolsText.match(/[A-Za-z]{1,5}|[0-9]{1,3}|[ \t]+\n?|\n|[^\sA-Za-z0-9]/g) || [];
    tokens += 24 + toolParts.length;
  }
  for (const m of messages || []) {
    tokens += 6;
    const contentText = typeof m?.content === "string" ? m.content : m?.content == null ? "" : JSON.stringify(m.content);
    const toolCallsText = m?.tool_calls ? JSON.stringify(m.tool_calls) : "";
    for (const text of [contentText, toolCallsText]) {
      if (!text) continue;
      const parts = text.match(/[A-Za-z]{1,5}|[0-9]{1,3}|[ \t]+\n?|\n|[^\sA-Za-z0-9]/g) || [];
      let count = 0;
      for (const p of parts) {
        if (/^[ \t]+$/.test(p)) count += 0.35;
        else count += 1;
      }
      tokens += Math.ceil(count);
    }
  }
  return tokens;
}

export function estimateExampleMaxSequenceTokens(example) {
  const sft = sftRow(example);
  let maxTokens = estimateQwenSequenceTokensUpperBound(sft.messages, sft.tools ?? null);
  if (example.correction) {
    const pref = preferenceRow(example);
    maxTokens = Math.max(
      maxTokens,
      estimateQwenSequenceTokensUpperBound([...pref.prompt, ...pref.chosen]),
      estimateQwenSequenceTokensUpperBound([...pref.prompt, ...pref.rejected])
    );
  }
  return maxTokens;
}

function qualificationBlockers(counts, minimums) {
  const blockers = [];
  for (const split of ["training", "validation", "holdout"]) {
    const countKey = `${split}Examples`;
    if (counts[countKey] < minimums[countKey]) {
      blockers.push(`${split}-examples:${counts[countKey]}/${minimums[countKey]}`);
    }
  }
  if (counts.taskFamilies < minimums.taskFamilies) {
    blockers.push(`task-families:${counts.taskFamilies}/${minimums.taskFamilies}`);
  }
  return blockers;
}

function jsonLines(rows) {
  return rows.length === 0 ? "" : `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

async function writeImmutable(path, contents) {
  let handle;
  try {
    handle = await open(path, "wx", 0o600);
    await handle.writeFile(contents, "utf8");
    await handle.sync();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (await readFile(path, "utf8") !== contents) {
      throw new Error(`Immutable AMOS-native training artifact differs: ${path}`);
    }
  } finally {
    await handle?.close();
  }
}

function jsonObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return structuredClone(value);
}

function requiredId(value, label) {
  const id = requiredText(value, label, 500);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(id)) {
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

function enumValue(value, values, label) {
  if (!values.has(value)) throw new Error(`${label} is unsupported`);
  return value;
}

function boundedInteger(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 1_000_000) {
    throw new Error(`${label} must be an integer from 0 to 1000000`);
  }
  return number;
}
