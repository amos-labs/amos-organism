import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileAmosNativeTrainingDataset } from "../src/amosNativeTrainingDataset.js";
import { ingestAmosdTracesToStore, scrubSecrets } from "../src/amosdTraceBridge.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";

test("scrubs credentials and ingests only consented verified amosd traces with training_payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amos-amosd-bridge-"));
  try {
    const store = await openSwarmLearningStore(join(dir, "store"));
    const tracesPath = join(dir, "organism_traces.jsonl");
    const amosLabs = "426b4297-73f3-45df-936a-dee3c263fa1b";
    const nuvola = "67955888-1fb8-4b28-baa8-9d02eb36a0b2";
    const unconsentedCustomer = "99999999-9999-4999-8999-999999999999";

    const lines = [
      // Legacy digest-only line (no training_payload) -> skipped cleanly
      {
        schema_version: "amos-organism-trace/v1",
        episode_id: "legacy-1",
        tenant_id: amosLabs,
        role: "dag_orchestrator",
        task_digest: "abc123",
        verifier_outcome: "passed",
        checks: [{ node: "respond", status: "completed" }],
        timestamp: 1796823040
      },
      // Unconsented customer tenant -> refused fail-closed
      {
        schema_version: "amos-organism-trace/v1",
        episode_id: "customer-1",
        tenant_id: unconsentedCustomer,
        role: "dag_orchestrator",
        task_digest: "def456",
        verifier_outcome: "passed",
        checks: [{ node: "verify", status: "passed" }],
        training_payload: { user: "Private prompt", assistant: "Private answer", deidentified: true },
        timestamp: 1796823041
      },
      // Consented Nuvola verified trace with repair pair + secret to scrub -> ingested
      {
        schema_version: "amos-organism-trace/v1",
        episode_id: "nuvola-1",
        tenant_id: nuvola,
        role: "executive_brief",
        task_digest: "ghi789",
        verifier_outcome: "passed",
        checks: [{ node: "arithmetic", status: "passed" }, { node: "optional_slack_notify", status: "skipped" }],
        training_payload: {
          task_family: "nuvola-operating-judgment",
          user: "Weekly figures with token Bearer supersecrettoken123456: what is priority #1?",
          assistant: "Priority #1: resolve failed backup-card retries ($4.2k MRR at risk).",
          rejected_attempt: "Looks fine overall.",
          rejection_reason: "missed highest-leverage MRR leak",
          deidentified: true
        },
        timestamp: 1796823042
      }
    ].map((row) => JSON.stringify(row)).join("\n");
    writeFileSync(tracesPath, `${lines}\n`, "utf8");

    const summary = await ingestAmosdTracesToStore({
      tracesPath,
      store,
      consentedTenantIds: [amosLabs, nuvola]
    });

    assert.equal(summary.scanned, 3);
    assert.equal(summary.ingested, 1);
    assert.equal(summary.skipped.length, 2);
    assert.equal(summary.skipped[0].reason, "no-reconstructible-training-payload");
    assert.equal(summary.skipped[1].reason, "tenant-not-consented");

    const compiled = await compileAmosNativeTrainingDataset({
      store,
      plan: {
        schema: "amos.swarm-substrate-adapter-training",
        version: 1,
        id: "test-plan",
        base: { model: "qwen4-35b-a3b-q6-128k" },
        data: { minimumTrainingEpisodes: 1, minimumValidationEpisodes: 0, minimumHoldoutEpisodes: 0, minimumTaskFamilies: 1 }
      }
    });
    assert.equal(compiled.manifest.counts.examples, 1);
    assert.equal(compiled.manifest.counts.preferencePairs, 1);
    assert.ok(!compiled.contents.trainingSft.includes("supersecrettoken123456"));
    assert.ok(compiled.contents.trainingSft.includes("[redacted:secret]"));
    assert.equal(scrubSecrets("Bearer abcdefghijklmnop"), "[redacted:secret]");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
