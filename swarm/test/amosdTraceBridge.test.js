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

test("emits both 1-turn DPO and 2-turn frontier-checker repair trajectories for CLI coding traces and skips non-deidentified rows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amos-amosd-coding-repair-"));
  try {
    const store = await openSwarmLearningStore(join(dir, "store"));
    const tracesPath = join(dir, "organism_traces.jsonl");
    const amosLabs = "426b4297-73f3-45df-936a-dee3c263fa1b";

    const lines = [
      {
        schema_version: "amos-organism-trace/v1",
        episode_id: "unscrubbed-1",
        tenant_id: amosLabs,
        role: "coding",
        task_digest: "bad111",
        verifier_outcome: "passed",
        checks: [{ node: "pytest", status: "passed" }],
        training_payload: {
          task_family: "amosd-coding-verified",
          user: "Fix webhook bug",
          assistant: "Fixed webhook.",
          target_kind: "verified-patch-review",
          deidentified: false
        },
        timestamp: 1796823050
      },
      {
        schema_version: "amos-organism-trace/v1",
        episode_id: "coding-repair-1",
        tenant_id: amosLabs,
        role: "coding",
        provider: "amos-qwen",
        model: "qwen4-35b-a3b",
        task_digest: "fix999",
        verifier_outcome: "passed",
        checks: [{ node: "independent_verification_probe", status: "passed" }, { node: "pytest -q", status: "passed" }],
        training_payload: {
          task_family: "amosd-coding-verified",
          user: "Handle empty Stripe Connect payout array without throwing IndexError.",
          assistant: "Guarded empty payout array before indexing `payouts[0]` and verified probe + pytest.",
          rejected_attempt: "Indexed `payouts[0]` directly without checking `if not payouts:`.",
          rejection_reason: "Example exited 1. IndexError: list index out of range on empty payouts=[]",
          checker_critique: "Independent verification. Empty payouts=[] should return None rather than raising IndexError.\nExample exited 1. IndexError: list index out of range",
          target_kind: "verified-patch-review",
          deidentified: true
        },
        timestamp: 1796823055
      }
    ].map((row) => JSON.stringify(row)).join("\n");
    writeFileSync(tracesPath, `${lines}\n`, "utf8");

    const summary = await ingestAmosdTracesToStore({
      tracesPath,
      store,
      consentedTenantIds: [amosLabs]
    });
    assert.equal(summary.scanned, 2);
    assert.equal(summary.ingested, 1);
    assert.equal(summary.ingestedRepairTrajectories, 1);
    assert.equal(summary.skipped.length, 1);
    assert.equal(summary.skipped[0].reason, "not-deidentified");

    const compiled = await compileAmosNativeTrainingDataset({
      store,
      plan: {
        schema: "amos.swarm-substrate-adapter-training",
        version: 1,
        id: "test-coding-plan",
        base: { model: "qwen4-35b-a3b-q6-128k" },
        data: { minimumTrainingEpisodes: 1, minimumValidationEpisodes: 0, minimumHoldoutEpisodes: 0, minimumTaskFamilies: 1 }
      },
      splitStrategy: "within-family"
    });
    assert.equal(compiled.manifest.counts.examples, 2);
    assert.equal(compiled.manifest.counts.preferencePairs, 2);
    const sftRows = compiled.contents.trainingSft.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(sftRows.some((r) => r.messages.length === 3), true, "expected 1-turn SFT row");
    assert.equal(sftRows.some((r) => r.messages.length === 5), true, "expected 2-turn frontier-checker repair SFT row");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
