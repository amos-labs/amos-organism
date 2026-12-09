import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compileAmosNativeTrainingDataset } from "../src/amosNativeTrainingDataset.js";
import { ingestPlatformManifestsToStore, parsePlatformEventsJsonl } from "../src/platformContentBridge.js";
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

test("ingests verified Platform mission content manifests into Swarm Learning Store and refuses holdouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amos-platform-bridge-"));
  try {
    const store = await openSwarmLearningStore(dir);
    const tenantId = "426b4297-73f3-45df-936a-dee3c263fa1b";
    const obj = contentItem(tenantId, "objective", { objective: "Audit Nuvola renewal cohort churn" });
    const tool = contentItem(tenantId, "tool_result", { tool: "churn_snapshot", churnRate: 0.042 }, { stepPosition: 1 });
    const failed = contentItem(tenantId, "planner_output", { planner_output: { action: "guess" } }, { stepPosition: 2, hostAcceptance: "failed", failureClass: "ungrounded_claim" });
    const accepted = contentItem(tenantId, "planner_output", { planner_output: { action: "report_churn", churnRate: 0.042, receiptGrounded: true } }, { stepPosition: 3, hostAcceptance: "executed" });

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
          source: { operationKeys: ["nuvola.churn_audit"] }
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
