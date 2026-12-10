import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  admitVerifiedBusinessMemoryGenes,
  deriveLearningSelectionSnapshot,
  FileEventStore,
  validateBusinessMemoryProcedureStore,
  validateLearningSelectionSnapshot,
} from "../src/index.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const qwenStore = validateBusinessMemoryProcedureStore(
  JSON.parse(readFileSync(join(repoRoot, "swarm/benchmarks/business-memory-procedures-harvested-qwen-2026-09-04.json"), "utf8")),
);
const opusStore = validateBusinessMemoryProcedureStore(
  JSON.parse(readFileSync(join(repoRoot, "swarm/benchmarks/business-memory-procedures-harvested-opus-2026-09-04.json"), "utf8")),
);

test("admits verified Business Memory procedures idempotently and publishes valid learning-selection-snapshot procedures", () => {
  const dir = mkdtempSync(join(tmpdir(), "bm-gene-admission-"));
  const eventsPath = join(dir, "events.jsonl");
  const store = new FileEventStore(eventsPath);

  const first = admitVerifiedBusinessMemoryGenes({
    eventStore: store,
    stores: [qwenStore, opusStore],
  });
  assert.equal(first.admittedGenes.length, 4);
  assert.equal(first.recordedOutcomes.length, 32);

  // Re-running is strictly idempotent (zero duplicate events).
  const countAfterFirst = store.events().length;
  const second = admitVerifiedBusinessMemoryGenes({
    eventStore: store,
    stores: [qwenStore, opusStore],
  });
  assert.equal(second.admittedGenes.length, 4);
  assert.equal(store.events().length, countAfterFirst);

  const derived = deriveLearningSelectionSnapshot({
    events: new FileEventStore(eventsPath).events(),
    id: "snapshot-bm-test",
    compatibleRuntimes: [
      { modelId: "qwen4-35b-a3b-q6-128k", adapterArtifactSha256: null, runtimeRevision: "b1297300" },
    ],
    tokenBound: 4096,
    now: new Date("2026-12-10T04:00:00Z"),
  });
  assert.equal(derived.chain.genes, 4);
  assert.equal(derived.chain.published, 4);
  assert.equal(derived.chain.withheld, 0);
  validateLearningSelectionSnapshot(derived.snapshot);
  for (const proc of derived.snapshot.procedures) {
    assert.equal(proc.guidance, "guide");
    assert.ok(proc.evidence.verifiedPasses >= 6);
    assert.ok(proc.statement.length <= 600);
  }
});

test("refuses holdout-pool or tampered business-memory procedure stores", () => {
  assert.throws(
    () => validateBusinessMemoryProcedureStore({ ...qwenStore, pool: "holdout" }),
    /Holdout-pool/,
  );
  assert.throws(
    () => validateBusinessMemoryProcedureStore({ ...qwenStore, candidateCount: 999 }),
    /digest does not match/,
  );
});
