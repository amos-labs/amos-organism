import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  compileAmosNativeTrainingDataset,
  createAmosSystemTrainingExample,
  writeAmosNativeTrainingDataset,
  sftRow
} from "../src/amosNativeTrainingDataset.js";
import { createSwarmLearningEpisode } from "../src/swarmLearningArena.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";

const plan = {
  schema: "amos.swarm-substrate-adapter-training",
  id: "adapter-test-v1",
  base: { model: "qwen-test" },
  data: {
    minimumTrainingEpisodes: 1,
    minimumValidationEpisodes: 1,
    minimumHoldoutEpisodes: 1,
    minimumTaskFamilies: 3
  }
};

function exampleInput(id, episodeId, family, correction = false) {
  return {
    id,
    sourceEpisodeId: episodeId,
    taskFamily: family,
    role: "tool-specialist",
    input: {
      system: "Follow the governed AMOS tool contract.",
      user: `Produce the verified ${family} transition for ${episodeId}.`
    },
    target: { kind: "tool-call", content: `{"operation":"${family}"}` },
    correction: correction ? {
      rejectedContent: "{}",
      verifierSignal: "required operation was absent"
    } : null,
    safeguards: {
      credentialsRemoved: true,
      tenantFactsRemoved: true,
      hiddenReasoningExcluded: true,
      independentVerifierSelected: true,
      licensedForTraining: true
    }
  };
}

async function recordTrainingEpisode(store, index, family, correction = false, dataPolicy = null) {
  const id = `episode-${index}`;
  const example = createAmosSystemTrainingExample(
    exampleInput(`example-${index}`, id, family, correction)
  );
  const exampleDigest = await store.putBlob(`${JSON.stringify(example)}\n`);
  return store.recordEpisode(createSwarmLearningEpisode({
    id,
    treatmentId: "amos-native-fixture",
    partition: dataPolicy?.sourceClass === "public-benchmark" ? "development" : "operations",
    task: { source: "amos-missions", name: family, ref: `mission:${index}`, checksum: null },
    model: {
      provider: "amos",
      name: "qwen-test",
      agent: "amos-holographic-swarm",
      agentVersion: "1",
      sharedBackbone: true
    },
    execution: {
      status: "completed",
      startedAt: "2026-08-23T10:00:00Z",
      finishedAt: "2026-08-23T10:01:00Z",
      exception: null
    },
    verifier: {
      kind: "fixture-verifier",
      status: "passed",
      score: 1,
      evidenceRefs: [`receipt:${index}`]
    },
    artifacts: [{
      ref: `artifact:${index}`,
      kind: "fixture",
      status: "collected",
      digest: String(index).padStart(64, "a").slice(-64)
    }],
    traces: [{
      ref: `blob:sha256:${exampleDigest}/example.json`,
      kind: "amos-system-training-example",
      status: "collected",
      digest: exampleDigest
    }],
    ecology: {
      ref: `ecology:${index}`,
      digest: String(index).padStart(64, "b").slice(-64),
      status: "completed",
      agentCount: 3,
      assignmentCount: 4
    },
    curriculumSignals: [],
    dataPolicy: dataPolicy || {
      sourceClass: "internal-authorized",
      permittedUses: ["evaluation", "research", "training"],
      trainingApproved: true,
      contaminationTags: []
    }
  }));
}

test("AMOS system training examples require every privacy and verification safeguard", () => {
  const input = exampleInput("example-1", "episode-1", "tool-use");
  input.safeguards.hiddenReasoningExcluded = false;
  assert.throws(() => createAmosSystemTrainingExample(input), /hiddenReasoningExcluded/);
});

test("the exporter produces immutable family-disjoint SFT and preference datasets", async () => {
  const root = await mkdtemp(join(tmpdir(), "amos-native-store-"));
  const output = await mkdtemp(join(tmpdir(), "amos-native-output-"));
  const store = await openSwarmLearningStore(root);
  await recordTrainingEpisode(store, 1, "tool-use", true);
  await recordTrainingEpisode(store, 2, "artifact-build");
  await recordTrainingEpisode(store, 3, "recovery");

  const dataset = await compileAmosNativeTrainingDataset({ store, plan });
  assert.equal(dataset.ready, true);
  assert.deepEqual(dataset.manifest.blockers, []);
  assert.equal(dataset.manifest.counts.examples, 3);
  assert.equal(dataset.manifest.counts.preferencePairs, 1);
  assert.equal(dataset.manifest.safeguards.publicBenchmarksExcluded, true);

  const written = await writeAmosNativeTrainingDataset(output, dataset);
  const manifest = JSON.parse(await readFile(join(written.output, "dataset-manifest.json"), "utf8"));
  assert.equal(manifest.digest, dataset.manifest.digest);
  assert.match(await readFile(join(output, "training.sft.jsonl"), "utf8"), /messages/);
  await writeAmosNativeTrainingDataset(output, dataset);
});

async function splitMembership(output, dataset) {
  await writeAmosNativeTrainingDataset(output, dataset);
  const ids = {};
  for (const split of ["training", "validation", "holdout"]) {
    const text = await readFile(join(output, `${split}.sft.jsonl`), "utf8");
    ids[split] = new Set(text.split("\n").filter(Boolean).map((line) => JSON.parse(line).metadata.exampleId));
  }
  return ids;
}

test("licensed public development examples stay in training and never reach validation or holdout", async () => {
  const root = await mkdtemp(join(tmpdir(), "amos-native-mixed-"));
  const output = await mkdtemp(join(tmpdir(), "amos-native-mixed-out-"));
  const store = await openSwarmLearningStore(root);
  await recordTrainingEpisode(store, 1, "tool-use", true, {
    sourceClass: "public-benchmark",
    permittedUses: ["research", "training"],
    trainingApproved: true,
    contaminationTags: [
      "license:apache-2.0:terminal-bench-3.0.0-production-planning",
      "exclude-eval:terminal-bench-3.0.0:production-planning"
    ]
  });
  // Enough evaluation-eligible families to populate validation and holdout.
  for (const [index, family] of [[2, "artifact-build"], [3, "recovery"], [4, "async"], [5, "numeric"], [6, "governed"]]) {
    await recordTrainingEpisode(store, index, family);
  }

  const dataset = await compileAmosNativeTrainingDataset({ store, plan });
  assert.equal(dataset.ready, true);
  assert.equal(dataset.manifest.counts.publicBenchmarkEpisodes, 1);
  assert.deepEqual(dataset.manifest.evaluationExclusions, [
    "exclude-eval:terminal-bench-3.0.0:production-planning"
  ]);
  const ids = await splitMembership(output, dataset);
  assert.ok(ids.training.has("example-1"), "the development example is used for training");
  assert.ok(!ids.validation.has("example-1") && !ids.holdout.has("example-1"), "and never held out for evaluation");
  assert.ok(ids.validation.size > 0 && ids.holdout.size > 0, "evaluation splits are populated from eligible families");
});

test("nine-family probe: development/training-only families never contaminate the evaluation files", async () => {
  const root = await mkdtemp(join(tmpdir(), "amos-native-probe-"));
  const output = await mkdtemp(join(tmpdir(), "amos-native-probe-out-"));
  const store = await openSwarmLearningStore(root);
  // One development-lineage family (rights-cleared synthetic, training-only, eval-excluded), like the
  // calculator-runway derivatives, mixed with eight ordinary evaluation-eligible families.
  await recordTrainingEpisode(store, 1, "calculator-runway", true, {
    sourceClass: "rights-cleared-synthetic",
    permittedUses: ["research", "training"],
    trainingApproved: true,
    contaminationTags: ["exclude-eval:live-review-runway-development-family"]
  });
  const evalFamilies = ["tool-use", "artifact-build", "recovery", "async", "numeric", "governed", "tenant", "reuse"];
  for (const [offset, family] of evalFamilies.entries()) {
    await recordTrainingEpisode(store, offset + 2, family);
  }

  const dataset = await compileAmosNativeTrainingDataset({ store, plan });
  assert.equal(dataset.ready, true);
  const ids = await splitMembership(output, dataset);
  assert.ok(ids.training.has("example-1"), "the development example trains");
  for (const split of ["validation", "holdout"]) {
    assert.ok(!ids[split].has("example-1"), `no development example reaches ${split}`);
    assert.ok(ids[split].size > 0, `${split} is populated from the eight eligible families`);
  }
});

test("the current public-benchmark-only store stays safely data-gated", async () => {
  const root = await mkdtemp(join(tmpdir(), "amos-native-empty-"));
  const store = await openSwarmLearningStore(root);
  const dataset = await compileAmosNativeTrainingDataset({ store, plan });
  assert.equal(dataset.ready, false);
  assert.ok(dataset.manifest.blockers.includes("training-examples:0/1"));
  await assert.rejects(
    () => writeAmosNativeTrainingDataset(join(root, "output"), dataset),
    /unqualified/
  );
});

// Actual native Desktop tool-trajectory fixtures (frozen Agent 764847a0), copied byte-for-byte from
// coordination/artifacts/pilot-dataset-review-20260908/desktop-training-trace-fixtures.json.
const NATIVE_TRACE = JSON.parse(
  await readFile(new URL("./fixtures/desktop-training-trace-fixtures-20260908.json", import.meta.url), "utf8"),
);

// Map a native trajectory (system, user, [assistant call, tool result]..., final assistant) to an
// AMOS training-example input: everything before the final assistant is masked context.
function traceExampleInput(fixture, id) {
  const messages = fixture.messages;
  const final = messages.at(-1);
  return {
    id, sourceEpisodeId: `episode-${id}`, taskFamily: "calculator-runway", role: "tool-specialist",
    input: {
      system: messages[0].content,
      user: messages[1].content,
      toolTrace: { contextTurns: structuredClone(messages.slice(2, -1)), tools: structuredClone(fixture.tools) }
    },
    target: { kind: "tool-call", content: final.content },
    correction: null,
    safeguards: { credentialsRemoved: true, tenantFactsRemoved: true, hiddenReasoningExcluded: true, independentVerifierSelected: true, licensedForTraining: true }
  };
}

test("the compiler emits a real native Desktop tool trajectory verbatim with parsed tool arguments", () => {
  const fixture = NATIVE_TRACE.examples[0];
  const example = createAmosSystemTrainingExample(traceExampleInput(fixture, "example-native-usd"));
  const row = sftRow(example);
  // system, user, (assistant call, tool result) x2, final assistant target.
  assert.deepEqual(row.messages.map((m) => m.role), ["system", "user", "assistant", "tool", "assistant", "tool", "assistant"]);
  const call = row.messages[2];
  assert.equal(call.content, null, "an assistant tool-call turn keeps its null content");
  assert.equal(typeof call.tool_calls[0].function.arguments, "object", "string arguments are parsed to an object for the template");
  assert.equal(call.tool_calls[0].function.name, "desktop_calculate");
  assert.equal(row.messages[3].role, "tool");
  assert.ok(typeof row.messages[3].tool_call_id === "string" && row.messages[3].tool_call_id.length > 0, "tool turns keep their tool_call_id");
  assert.equal(row.messages.at(-1).content, fixture.messages.at(-1).content, "the final assistant is the supervised target");
  assert.deepEqual(row.tools, fixture.tools);
  // Deterministic, self-validating digest.
  assert.equal(createAmosSystemTrainingExample(traceExampleInput(fixture, "example-native-usd")).digest, example.digest);
});

test("both native trace fixtures compile and preserve their masked tool context", () => {
  for (const fixture of NATIVE_TRACE.examples) {
    const example = createAmosSystemTrainingExample(traceExampleInput(fixture, `example-${fixture.id}`));
    const row = sftRow(example);
    assert.equal(row.messages[0].role, "system");
    assert.equal(row.messages.at(-1).role, "assistant");
    assert.ok(row.tools.length >= 1);
    // Every masked assistant call preserves a parsed-object arguments payload.
    for (const m of row.messages.slice(2, -1)) {
      if (m.role === "assistant" && m.tool_calls) {
        for (const c of m.tool_calls) assert.equal(typeof c.function.arguments, "object");
      }
    }
  }
});

test("a plain example still renders three messages with no tools key and an unchanged digest", () => {
  const withoutTrace = createAmosSystemTrainingExample(exampleInput("example-plain", "episode-plain", "revenue"));
  assert.equal(withoutTrace.input.toolTrace, undefined, "no toolTrace key is added when none is supplied");
  const row = sftRow(withoutTrace);
  assert.deepEqual(row.messages.map((m) => m.role), ["system", "user", "assistant"]);
  assert.ok(!("tools" in row), "a tool-free row carries no tools key");
});

test("malformed tool traces are rejected: trailing assistant, empty turns/tools, non-JSON args, misplaced fields", () => {
  const fixture = NATIVE_TRACE.examples[0];
  const base = () => traceExampleInput(fixture, "example-bad");
  const withTrace = (mutate) => { const input = base(); mutate(input.input.toolTrace); return () => createAmosSystemTrainingExample(input); };
  assert.throws(withTrace((t) => t.contextTurns.push({ role: "assistant", content: "premature" })), /must not end with an assistant turn/);
  assert.throws(withTrace((t) => { t.tools = []; }), /tools must be a non-empty array/);
  assert.throws(withTrace((t) => { t.contextTurns[0].tool_calls[0].function.arguments = "{not json"; }), /arguments is not valid JSON/);
  assert.throws(withTrace((t) => { t.contextTurns[1].tool_calls = [{ function: { name: "x", arguments: {} } }]; }), /tool_calls is only valid on an assistant turn/);
});

// A corrected-tool-call example: mask the failed call + its error, supervise the corrected call.
function correctedCallExampleInput(fixture, id) {
  const m = fixture.messages;
  return {
    id, sourceEpisodeId: `episode-${id}`, taskFamily: "calculator-runway", role: "tool-specialist",
    input: { system: m[0].content, user: m[1].content, toolTrace: { contextTurns: structuredClone(m.slice(2, 4)), tools: structuredClone(fixture.tools) } },
    target: { kind: "tool-call", content: m[4].content, toolCalls: structuredClone(m[4].tool_calls) },
    correction: null,
    safeguards: { credentialsRemoved: true, tenantFactsRemoved: true, hiddenReasoningExcluded: true, independentVerifierSelected: true, licensedForTraining: true }
  };
}

test("a structured corrected-tool-call target supervises the tool_calls message with parsed args", () => {
  const fixture = NATIVE_TRACE.examples[0];
  const example = createAmosSystemTrainingExample(correctedCallExampleInput(fixture, "example-corrected-usd"));
  const row = sftRow(example);
  assert.deepEqual(row.messages.map((m) => m.role), ["system", "user", "assistant", "tool", "assistant"]);
  const final = row.messages.at(-1);
  assert.equal(final.content, null, "the corrected-call target keeps null content");
  assert.equal(typeof final.tool_calls[0].function.arguments, "object", "the target's string arguments are parsed to an object");
  assert.equal(final.tool_calls[0].function.name, "desktop_calculate");
  assert.deepEqual(row.tools, example.input.toolTrace.tools);
});

test("a first-call example (zero intermediate turns) supervises the tool call directly", () => {
  const fixture = NATIVE_TRACE.examples[0];
  const m = fixture.messages;
  const example = createAmosSystemTrainingExample({
    id: "example-firstcall", sourceEpisodeId: "e", taskFamily: "calc", role: "tool-specialist",
    input: { system: m[0].content, user: m[1].content, toolTrace: { contextTurns: [], tools: structuredClone(fixture.tools) } },
    target: { kind: "tool-call", toolCalls: structuredClone(m[2].tool_calls) },
    correction: null,
    safeguards: { credentialsRemoved: true, tenantFactsRemoved: true, hiddenReasoningExcluded: true, independentVerifierSelected: true, licensedForTraining: true }
  });
  const row = sftRow(example);
  assert.deepEqual(row.messages.map((mm) => mm.role), ["system", "user", "assistant"]);
  assert.ok(row.messages.at(-1).tool_calls.length >= 1);
  assert.equal(row.messages.at(-1).content, null);
});

test("a structured target requires a toolTrace tool schema", () => {
  assert.throws(() => createAmosSystemTrainingExample({
    id: "x", sourceEpisodeId: "e", taskFamily: "calc", role: "tool-specialist",
    input: { system: "s", user: "u" },
    target: { kind: "tool-call", toolCalls: [{ function: { name: "calc", arguments: {} } }] },
    correction: null,
    safeguards: { credentialsRemoved: true, tenantFactsRemoved: true, hiddenReasoningExcluded: true, independentVerifierSelected: true, licensedForTraining: true }
  }), /toolCalls requires an input.toolTrace/);
});

test("within-family split trains every task family with episode-disjoint holdout and upsamples real business episodes only in training", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amos-within-family-"));
  const store = await openSwarmLearningStore(dir);
  const families = ["family-a", "family-b", "family-c"];
  let idx = 1;
  for (const family of families) {
    for (let i = 0; i < 6; i += 1) {
      await recordTrainingEpisode(store, idx++, family, false, {
        sourceClass: "rights-cleared-synthetic",
        trainingApproved: true,
        permittedUses: ["training", "evaluation"],
        contaminationTags: []
      });
    }
  }
  // Add 3 real business episodes (Nuvola / SmileWise / AMOS Labs)
  for (let i = 0; i < 3; i += 1) {
    await recordTrainingEpisode(store, idx++, "real-business-mission", false, {
      sourceClass: "internal-authorized",
      trainingApproved: true,
      permittedUses: ["training", "evaluation"],
      contaminationTags: []
    });
  }
  const compiled = await compileAmosNativeTrainingDataset({
    store,
    plan,
    splitStrategy: "within-family",
    realEpisodeUpsample: 4
  });
  assert.equal(compiled.ready, true);
  assert.equal(compiled.manifest.splitUnit, "within-family");
  assert.equal(compiled.manifest.safeguards.sourceSplitsDisjointByEpisode, true);
  assert.equal(compiled.manifest.safeguards.sourceSplitsDisjointByMissionFamily, false);
  const trainRows = compiled.contents.trainingSft.trim().split("\n").map((l) => JSON.parse(l));
  const valRows = compiled.contents.validationSft.trim().split("\n").map((l) => JSON.parse(l));
  const holdoutRows = compiled.contents.holdoutSft.trim().split("\n").map((l) => JSON.parse(l));
  // Every family is represented in training
  const trainFamilies = new Set(trainRows.map((r) => r.metadata.taskFamily));
  for (const family of [...families, "real-business-mission"]) {
    assert.ok(trainFamilies.has(family), `expected ${family} in trainingSft`);
  }
  // Zero episode overlap between training and validation/holdout
  const trainEpisodes = new Set(trainRows.map((r) => r.metadata.sourceEpisodeId));
  for (const row of [...valRows, ...holdoutRows]) {
    assert.equal(trainEpisodes.has(row.metadata.sourceEpisodeId), false, "holdout/val episode leaked into training");
  }
  // Real business training rows were upsampled 4x in training only
  assert.ok(compiled.manifest.counts.realBusinessTrainingExamples >= 4);
  assert.equal(compiled.manifest.counts.realEpisodeUpsample, 4);
});

test("realEpisodeUpsample never inflates synthetic sleep-cycle harvested pairs even when sourceClass is internal-authorized", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amos-no-synthetic-upsample-"));
  const store = await openSwarmLearningStore(dir);
  for (const [fIdx, family] of ["family-a", "family-b", "family-c"].entries()) {
    for (let i = 0; i < 6; i += 1) {
      const id = `sleep-ep-${fIdx}-${i}`;
      const example = createAmosSystemTrainingExample(exampleInput(`sleep-ex-${fIdx}-${i}`, id, family));
      const digest = await store.putBlob(`${JSON.stringify(example)}\n`);
      await store.recordEpisode(createSwarmLearningEpisode({
        id,
        treatmentId: "amos-native-harvested-pairs-v1",
        partition: "operations",
        task: { source: "amos-curriculum-grading", name: family, ref: `sc:${fIdx}:${i}`, checksum: null },
        model: { provider: "amos", name: "qwen4-35b-a3b", agent: "amos-graded-substrate", agentVersion: "1", sharedBackbone: true },
        execution: { status: "completed", startedAt: "2026-12-09T00:00:00Z", finishedAt: "2026-12-09T00:00:01Z", exception: null },
        verifier: { kind: "amos-executable-contract-verifier", status: "passed", score: 1, evidenceRefs: [`v:${id}`] },
        artifacts: [{ ref: `a:${id}`, kind: "amos-harvested-pair", status: "collected", digest }],
        traces: [{ ref: `blob:sha256:${digest}/example.json`, kind: "amos-system-training-example", status: "collected", digest }],
        ecology: { ref: `e:${id}`, digest, status: "completed", agentCount: 1, assignmentCount: 1 },
        curriculumSignals: [family],
        dataPolicy: {
          sourceClass: "internal-authorized",
          trainingApproved: true,
          permittedUses: ["training", "evaluation"],
          contaminationTags: []
        }
      }));
    }
  }
  const compiled = await compileAmosNativeTrainingDataset({
    store,
    plan,
    splitStrategy: "within-family",
    realEpisodeUpsample: 4
  });
  assert.equal(compiled.ready, true);
  assert.equal(compiled.manifest.counts.realBusinessTrainingExamples, 0);
  // 3 families * (floor(6 * 0.7) = 4 train episodes) = 12 rows, NOT 48!
  assert.equal(compiled.manifest.counts.trainingExamples, 12);
});

test("within-family split keeps original scenarios, -repair variants, and harvested variants with identical opening user prompts in the exact same split", async () => {
  const dir = await mkdtemp(join(tmpdir(), "amos-zero-variant-leakage-"));
  const store = await openSwarmLearningStore(dir);
  for (const [fIdx, family] of ["family-a", "family-b", "family-c"].entries()) {
    for (let i = 1; i <= 10; i += 1) {
      const rootId = `amos-curriculum-training-0${fIdx + 1}-000${String(i).padStart(2, "0")}`;
      const openingPrompt = `Verify governed ${family} scenario #${i} against host receipts.`;
      const targetJson = `{"family":"${family}","scenario":${i},"status":"verified"}`;

      // 1) Original single-turn episode
      const origEx = createAmosSystemTrainingExample({
        ...exampleInput(`${rootId}-example`, rootId, family, true),
        input: { system: "Follow AMOS governance.", user: openingPrompt },
        target: { kind: "verified-synthesis", content: targetJson }
      });
      const origDigest = await store.putBlob(`${JSON.stringify(origEx)}\n`);
      await store.recordEpisode(createSwarmLearningEpisode({
        id: rootId,
        treatmentId: "amos-native-stage1-curriculum-v1",
        partition: "operations",
        task: { source: "amos-owned-generated-curriculum", name: family, ref: `c:${rootId}`, checksum: null },
        model: { provider: "amos", name: "gen", agent: "gen", agentVersion: "1", sharedBackbone: false },
        execution: { status: "completed", startedAt: "2026-12-10T00:00:00Z", finishedAt: "2026-12-10T00:00:01Z", exception: null },
        verifier: { kind: "amos-executable-contract-verifier", status: "passed", score: 1, evidenceRefs: [`v:${rootId}`] },
        artifacts: [{ ref: `a:${rootId}`, kind: "amos-contract-target", status: "collected", digest: origDigest }],
        traces: [{ ref: `blob:sha256:${origDigest}/example.json`, kind: "amos-system-training-example", status: "collected", digest: origDigest }],
        ecology: { ref: `e:${rootId}`, digest: origDigest, status: "completed", agentCount: 1, assignmentCount: 1 },
        curriculumSignals: [family],
        dataPolicy: { sourceClass: "rights-cleared-synthetic", trainingApproved: true, permittedUses: ["training", "evaluation"], contaminationTags: [] }
      }));

      // 2) 2-turn verifier-repair variant (`${rootId}-repair`)
      const repairId = `${rootId}-repair`;
      const repairEx = createAmosSystemTrainingExample({
        ...exampleInput(`${repairId}-example`, repairId, family, true),
        input: {
          system: "Follow AMOS governance.",
          user: openingPrompt,
          contextTurns: [
            { role: "assistant", content: `{"family":"${family}","scenario":${i},"status":"hallucinated"}` },
            { role: "user", content: "Independent verifier rejected that answer: unverified status." }
          ]
        },
        target: { kind: "recovery-transition", content: targetJson }
      });
      const repairDigest = await store.putBlob(`${JSON.stringify(repairEx)}\n`);
      await store.recordEpisode(createSwarmLearningEpisode({
        id: repairId,
        treatmentId: "amos-native-stage1-repair-curriculum-v1",
        partition: "operations",
        task: { source: "amos-owned-generated-curriculum", name: family, ref: `c:${repairId}`, checksum: null },
        model: { provider: "amos", name: "gen", agent: "gen", agentVersion: "1", sharedBackbone: false },
        execution: { status: "completed", startedAt: "2026-12-10T00:00:00Z", finishedAt: "2026-12-10T00:00:01Z", exception: null },
        verifier: { kind: "amos-executable-contract-verifier", status: "passed", score: 1, evidenceRefs: [`v:${repairId}`] },
        artifacts: [{ ref: `a:${repairId}`, kind: "amos-contract-target", status: "collected", digest: repairDigest }],
        traces: [{ ref: `blob:sha256:${repairDigest}/example.json`, kind: "amos-system-training-example", status: "collected", digest: repairDigest }],
        ecology: { ref: `e:${repairId}`, digest: repairDigest, status: "completed", agentCount: 1, assignmentCount: 1 },
        curriculumSignals: [family],
        dataPolicy: { sourceClass: "rights-cleared-synthetic", trainingApproved: true, permittedUses: ["training", "evaluation"], contaminationTags: [] }
      }));

      // 3) Sleep-cycle harvested grading variant (`harvest-curriculum-grading-<hash>`) with unrelated episode ID but identical opening prompt
      const harvestId = `harvest-curriculum-grading-${fIdx}-${i}-deadbeef`;
      const harvestEx = createAmosSystemTrainingExample({
        ...exampleInput(`${harvestId}-example`, harvestId, family, true),
        input: { system: "Follow AMOS governance.", user: openingPrompt },
        target: { kind: "verified-synthesis", content: `${targetJson}\n` }
      });
      const harvestDigest = await store.putBlob(`${JSON.stringify(harvestEx)}\n`);
      await store.recordEpisode(createSwarmLearningEpisode({
        id: harvestId,
        treatmentId: "amos-native-harvested-pairs-v1",
        partition: "operations",
        task: { source: "amos-curriculum-grading", name: family, ref: `h:${harvestId}`, checksum: null },
        model: { provider: "amos", name: "qwen4", agent: "graded", agentVersion: "1", sharedBackbone: true },
        execution: { status: "completed", startedAt: "2026-12-10T00:00:00Z", finishedAt: "2026-12-10T00:00:01Z", exception: null },
        verifier: { kind: "amos-executable-contract-verifier", status: "passed", score: 1, evidenceRefs: [`v:${harvestId}`] },
        artifacts: [{ ref: `a:${harvestId}`, kind: "amos-harvested-pair", status: "collected", digest: harvestDigest }],
        traces: [{ ref: `blob:sha256:${harvestDigest}/example.json`, kind: "amos-system-training-example", status: "collected", digest: harvestDigest }],
        ecology: { ref: `e:${harvestId}`, digest: harvestDigest, status: "completed", agentCount: 1, assignmentCount: 1 },
        curriculumSignals: [family],
        dataPolicy: { sourceClass: "internal-authorized", trainingApproved: true, permittedUses: ["training", "evaluation"], contaminationTags: [] }
      }));
    }
  }

  const compiled = await compileAmosNativeTrainingDataset({
    store,
    plan,
    splitStrategy: "within-family"
  });
  assert.equal(compiled.ready, true);

  const parsePrompts = (jsonl) => new Set(
    jsonl.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line).messages[1].content)
  );
  const trainPrompts = parsePrompts(compiled.contents.trainingSft);
  const valPrompts = parsePrompts(compiled.contents.validationSft);
  const holdoutPrompts = parsePrompts(compiled.contents.holdoutSft);

  assert.ok(trainPrompts.size > 0 && valPrompts.size > 0 && holdoutPrompts.size > 0);
  for (const p of valPrompts) {
    assert.equal(trainPrompts.has(p), false, `validation prompt leaked into training: ${p}`);
    assert.equal(holdoutPrompts.has(p), false, `validation prompt leaked into holdout: ${p}`);
  }
  for (const p of holdoutPrompts) {
    assert.equal(trainPrompts.has(p), false, `holdout prompt leaked into training: ${p}`);
  }
});
