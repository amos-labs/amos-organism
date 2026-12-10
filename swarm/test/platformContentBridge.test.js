import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileAmosNativeTrainingDataset } from "../src/amosNativeTrainingDataset.js";
import {
  createPlatformHttpContentFetcher,
  ingestPlatformManifestsToStore,
  parsePlatformEventsJsonl,
  PLATFORM_MISSION_WORKER_CONTRACT,
  PLATFORM_MISSION_WORKER_SYSTEM_PROMPT
} from "../src/platformContentBridge.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";

function contentItem(tenantId, kind, obj, extra = {}) {
  const bytes = Buffer.from(JSON.stringify(obj), "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const ref = `amos-content://${tenantId}/${sha256}`;
  return {
    item: { kind, ref, sha256, completeness: "complete", holdout: false, ...extra },
    response: {
      ref,
      sha256,
      kind,
      completeness: "complete",
      redaction: [],
      redaction_policy_version: "v1",
      byte_length: bytes.length,
      bytes_base64: bytes.toString("base64"),
      grant_receipt_id: "11111111-1111-4111-8111-111111111111"
    }
  };
}

test("ingests verified Platform mission content manifests with exact mission_intelligence.rs prompt parity and refuses holdouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amos-platform-bridge-"));
  try {
    const store = await openSwarmLearningStore(dir);
    const tenantId = "426b4297-73f3-45df-936a-dee3c263fa1b";
    const obj = contentItem(tenantId, "objective", { objective: "Audit Nuvola renewal cohort churn" });
    const tool = contentItem(tenantId, "tool_result", { tool: "churn_snapshot", churnRate: 0.042 }, { stepPosition: 1 });
    const failed = contentItem(tenantId, "planner_output", { planner_output: { decision: "tool", summary: "guess", verb: "guess", args: {} } }, { stepPosition: 2, hostAcceptance: "failed", failureClass: "ungrounded_claim" });
    const accepted = contentItem(tenantId, "planner_output", { planner_output: { decision: "verify", summary: "Churn verified at 4.2% from receipted churn_snapshot" } }, { stepPosition: 3, hostAcceptance: "executed" });

    const blobMap = new Map([
      [obj.item.ref, obj.response],
      [tool.item.ref, tool.response],
      [failed.item.ref, failed.response],
      [accepted.item.ref, accepted.response]
    ]);

    const ep1 = "platform-mission:426b4297:m1:completed:v1";
    const epHoldout = "platform-mission:426b4297:m2:completed:v1";

    const lines = [
      {
        id: `platform-episode:${ep1}`,
        type: "platform.experience-verified",
        missionId: "m1",
        occurredAt: "2026-12-09T18:00:00Z",
        payload: {
          episodeId: ep1,
          terminalStatus: "completed",
          source: { contractId: "c1", operationKeys: ["nuvola.churn_audit"] }
        }
      },
      {
        id: `platform-content-manifest:${ep1}`,
        type: "platform.content-manifest-received",
        missionId: "m1",
        occurredAt: "2026-12-09T18:00:01Z",
        payload: {
          episodeId: ep1,
          tenantId,
          contentSha256: "a".repeat(64),
          grantReceiptRef: "11111111-1111-4111-8111-111111111111",
          rightsTags: ["amos-owned", "training_content"],
          items: [obj.item, tool.item, failed.item, accepted.item],
          acceptedAttemptBindings: [{ stepPosition: 3, plannerAttempt: 2 }],
          evaluationExclusion: []
        }
      },
      {
        id: `platform-episode:${epHoldout}`,
        type: "platform.experience-verified",
        missionId: "m2",
        occurredAt: "2026-12-09T18:01:00Z",
        payload: { episodeId: epHoldout, terminalStatus: "completed", source: {} }
      },
      {
        id: `platform-content-manifest:${epHoldout}`,
        type: "platform.content-manifest-received",
        missionId: "m2",
        occurredAt: "2026-12-09T18:01:01Z",
        payload: {
          episodeId: epHoldout,
          tenantId,
          contentSha256: "b".repeat(64),
          grantReceiptRef: "11111111-1111-4111-8111-111111111111",
          rightsTags: ["amos-owned", "training_content"],
          items: [{ ...obj.item, holdout: true }, accepted.item],
          acceptedAttemptBindings: [{ stepPosition: 3 }],
          evaluationExclusion: [obj.item.ref]
        }
      }
    ].map((e) => JSON.stringify(e)).join("\n");

    const events = parsePlatformEventsJsonl(lines);
    const summary = await ingestPlatformManifestsToStore({
      events,
      store,
      fetchContent: async (ref) => blobMap.get(ref)
    });

    assert.equal(summary.scannedManifests, 2);
    assert.equal(summary.ingestedEpisodes, 1);
    assert.equal(summary.ingestedExamples, 1);
    assert.equal(summary.skipped.length, 1);
    assert.equal(summary.skipped[0].reason, "evaluation-holdout-excluded");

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

    // Verify exact mission_intelligence.rs serving prompt envelope parity
    const row = JSON.parse(compiled.contents.trainingSft.trim());
    assert.equal(row.messages[0].content, PLATFORM_MISSION_WORKER_SYSTEM_PROMPT);
    const envelope = JSON.parse(row.messages[1].content);
    assert.equal(envelope.contract, PLATFORM_MISSION_WORKER_CONTRACT);
    assert.equal(envelope.mission.objective, "Audit Nuvola renewal cohort churn");
    assert.equal(envelope.mission.planner_attempt, 2);
    assert.equal(envelope.mission.recent_steps.length, 1);
    assert.deepEqual(envelope.mission.recent_steps[0].observed_result, { tool: "churn_snapshot", churnRate: 0.042 });
    assert.equal(envelope.mission.recovery_feedback.failure_class, "ungrounded_claim");
    assert.equal(envelope.workflow_guidance, null);
    assert.equal("adjust_prospecting_profile" in envelope.output_schema, false);
    assert.equal(row.metadata.targetKind, "verified-synthesis");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ingests iterative prospecting Missions whose outer event is experience-negative when terminalAssessment is clean complete, and excludes transport-validation IDs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amos-platform-iterative-"));
  try {
    const store = await openSwarmLearningStore(dir);
    const tenantId = "426b4297-73f3-45df-936a-dee3c263fa1b";
    const obj = contentItem(tenantId, "objective", { objective: "Find 25 qualified Texas agency training coordinators" });
    const accepted = contentItem(
      tenantId,
      "planner_output",
      { planner_output: { decision: "tool", summary: "Run prospecting batch", verb: "run_prospecting_batch", args: { batch_size: 10 }, checkpoint: { batch: 1 } } },
      { stepPosition: 1, hostAcceptance: "executed" }
    );
    const blobMap = new Map([
      [obj.item.ref, obj.response],
      [accepted.item.ref, accepted.response]
    ]);

    const iterativeEp = "platform-mission:426b4297:m-iter:completed:v1";
    const transportValidationEp = "platform-mission:7f80fdb1-a26d-41e8-95ac-451aeaa54e32:a10c9080-71f9-48e3-96b9-f6e2185332a0:completed:v1";

    const lines = [
      {
        id: `platform-episode:${iterativeEp}`,
        type: "platform.experience-negative",
        missionId: "m-iter",
        occurredAt: "2026-12-09T19:00:00Z",
        payload: {
          episodeId: iterativeEp,
          terminalStatus: "completed",
          source: {
            missionId: "m-iter",
            contractId: "c-iter",
            operationKeys: ["run_prospecting_batch"],
            verification: {
              allPassed: false,
              failedCount: 12,
              passedCount: 1,
              totalCount: 13,
              terminalAssessment: {
                schema: "amos.platform-mission-terminal-assessment",
                version: 1,
                missionId: "m-iter",
                contractId: "c-iter",
                status: "complete",
                counts: { pass: 1, fail: 0, unknown: 0, noEvidence: 0, disqualified: 0 }
              }
            }
          }
        }
      },
      {
        id: `platform-content-manifest:${iterativeEp}`,
        type: "platform.content-manifest-received",
        missionId: "m-iter",
        occurredAt: "2026-12-09T19:00:01Z",
        payload: {
          episodeId: iterativeEp,
          tenantId,
          contentSha256: "c".repeat(64),
          grantReceiptRef: "11111111-1111-4111-8111-111111111111",
          rightsTags: ["amos-owned", "training_content"],
          items: [obj.item, accepted.item],
          acceptedAttemptBindings: [{ stepPosition: 1, plannerAttempt: 1 }],
          evaluationExclusion: []
        }
      },
      {
        id: `platform-episode:${transportValidationEp}`,
        type: "platform.experience-verified",
        missionId: "a10c9080-71f9-48e3-96b9-f6e2185332a0",
        occurredAt: "2026-09-07T21:54:10.243Z",
        payload: { episodeId: transportValidationEp, terminalStatus: "completed", source: {} }
      },
      {
        id: `platform-content-manifest:${transportValidationEp}`,
        type: "platform.content-manifest-received",
        missionId: "a10c9080-71f9-48e3-96b9-f6e2185332a0",
        occurredAt: "2026-09-07T21:54:11.000Z",
        payload: {
          episodeId: transportValidationEp,
          tenantId,
          contentSha256: "d".repeat(64),
          grantReceiptRef: "11111111-1111-4111-8111-111111111111",
          rightsTags: ["amos-owned", "training_content"],
          items: [obj.item, accepted.item],
          acceptedAttemptBindings: [{ stepPosition: 1 }],
          evaluationExclusion: []
        }
      }
    ].map((e) => JSON.stringify(e)).join("\n");

    const summary = await ingestPlatformManifestsToStore({
      events: parsePlatformEventsJsonl(lines),
      store,
      fetchContent: async (ref) => blobMap.get(ref)
    });

    assert.equal(summary.ingestedEpisodes, 1);
    assert.equal(summary.skipped.length, 1);
    assert.equal(summary.skipped[0].reason, "transport-validation-excluded");

    const episodes = await store.listEpisodes();
    const blob = JSON.parse((await store.readBlob(episodes[0].traces[0].digest)).toString("utf8"));
    const envelope = JSON.parse(blob.input.user);
    assert.ok(typeof envelope.workflow_guidance === "string" && envelope.workflow_guidance.includes("adjust_prospecting_profile"));
    assert.equal("adjust_prospecting_profile" in envelope.output_schema, true);
    assert.equal(blob.target.kind, "tool-call");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createPlatformHttpContentFetcher authenticates with X-Admin-Key matching Platform AdminAuth", async () => {
  let seenHeaders = null;
  let seenUrl = null;
  const fetcher = createPlatformHttpContentFetcher({
    baseUrl: "https://app.amoslabs.com/",
    adminKey: "test-admin-secret",
    fetchImpl: async (url, init) => {
      seenUrl = url;
      seenHeaders = init.headers;
      return {
        ok: true,
        json: async () => ({ ok: true })
      };
    }
  });
  await fetcher("amos-content://426b4297-73f3-45df-936a-dee3c263fa1b/abcd");
  assert.ok(seenUrl.startsWith("https://app.amoslabs.com/api/v1/admin/learning/content?ref="));
  assert.equal(seenHeaders["x-admin-key"], "test-admin-secret");
  assert.equal(seenHeaders["x-admin-actor"], "amos-organism-ingest");
  assert.equal("authorization" in seenHeaders, false);
});
