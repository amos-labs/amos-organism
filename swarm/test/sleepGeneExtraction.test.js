import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  deriveLearningSelectionSnapshot,
  FileEventStore,
  validateLearningSelectionSnapshot,
} from "../../src/index.ts";
import { createAmosSystemTrainingExample } from "../src/amosNativeTrainingDataset.js";
import { extractSleepVerifiedGeneBundle } from "../src/sleepGeneExtraction.js";
import { createSwarmLearningEpisode } from "../src/swarmLearningArena.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

test("extracts verified sleep-cycle repair genes from SwarmLearningStore and admits them via importTraceBundle into a live snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sleep-gene-harvest-"));
  try {
    const store = await openSwarmLearningStore(join(dir, "store"));
    for (let i = 0; i < 3; i += 1) {
      const epId = `sleep-rec-${i}`;
      const example = createAmosSystemTrainingExample({
        id: `ex-rec-${i}`,
        sourceEpisodeId: epId,
        taskFamily: "recover-without-replaying-completed-actions",
        role: "recovery-specialist",
        input: { system: "Governed recovery worker", user: `Recover step ${i}` },
        target: { kind: "recovery-transition", content: `{"recovered":${i}}` },
        correction: { rejectedContent: `{"replayed":${i}}`, verifierSignal: "pending-untouched" },
        safeguards: {
          credentialsRemoved: true,
          tenantFactsRemoved: true,
          hiddenReasoningExcluded: true,
          independentVerifierSelected: true,
          licensedForTraining: true,
        },
      });
      const blobDigest = await store.putBlob(`${JSON.stringify(example)}\n`);
      await store.recordEpisode(createSwarmLearningEpisode({
        id: epId,
        treatmentId: "amos-native-harvested-pairs-v1",
        partition: "operations",
        task: {
          source: "amos-curriculum-grading",
          name: "recover-without-replaying-completed-actions",
          ref: `sc:${i}`,
          checksum: null,
        },
        model: { provider: "amos", name: "qwen4-35b-a3b", agent: "amos-graded-substrate", agentVersion: "1", sharedBackbone: true },
        execution: { status: "completed", startedAt: "2026-12-09T10:00:00.000Z", finishedAt: "2026-12-09T10:00:05.000Z", exception: null },
        verifier: { kind: "amos-executable-contract-verifier", status: "passed", score: 1, evidenceRefs: [`verifier:${epId}`] },
        artifacts: [{ ref: `artifact:${epId}`, kind: "amos-harvested-pair", status: "collected", digest: blobDigest }],
        traces: [{ ref: `blob:sha256:${blobDigest}/example.json`, kind: "amos-system-training-example", status: "collected", digest: blobDigest }],
        ecology: { ref: `eco:${epId}`, digest: blobDigest, status: "completed", agentCount: 1, assignmentCount: 1 },
        curriculumSignals: ["recover-without-replaying-completed-actions"],
        dataPolicy: {
          sourceClass: "internal-authorized",
          trainingApproved: true,
          permittedUses: ["training", "evaluation"],
          contaminationTags: [],
        },
      }));
    }

    const { bundle, qualifiedFamilies } = await extractSleepVerifiedGeneBundle({
      store,
      minVerifiedRepairs: 3,
    });
    assert.equal(qualifiedFamilies, 1);
    assert.equal(bundle.entries.length, 1);
    assert.equal(bundle.approvals.length, 1);

    const bundlePath = join(dir, "sleep-genes.json");
    const eventsPath = join(dir, "events.jsonl");
    writeFileSync(bundlePath, JSON.stringify(bundle, null, 2));

    const imported = spawnSync(
      process.execPath,
      [join(repoRoot, "scripts/importTraceBundle.ts"), bundlePath, eventsPath],
      { encoding: "utf8" },
    );
    assert.equal(imported.status, 0, imported.stderr);
    const importSummary = JSON.parse(imported.stdout);
    assert.equal(importSummary.admittedGenes, 1);
    assert.equal(importSummary.recordedOutcomes, 1);

    const derived = deriveLearningSelectionSnapshot({
      events: new FileEventStore(eventsPath).events(),
      id: "snapshot-sleep-genes",
      compatibleRuntimes: [
        { modelId: "qwen4-35b-a3b-q6-128k", adapterArtifactSha256: null, runtimeRevision: "b1297300" },
      ],
      tokenBound: 4096,
      now: new Date("2026-12-10T04:00:00Z"),
    });
    assert.equal(derived.chain.published, 1);
    assert.ok(derived.snapshot.procedures[0].statement.includes("Keep all pending actions"));
    validateLearningSelectionSnapshot(derived.snapshot);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
