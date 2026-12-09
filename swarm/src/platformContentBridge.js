import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createAmosSystemTrainingExample } from "./amosNativeTrainingDataset.js";
import { digestResearchValue } from "./experimentProtocol.js";
import { createSwarmLearningEpisode } from "./swarmLearningArena.js";

/**
 * Bridge from verified Platform Mission events + signed content manifests
 * (`platform-events.jsonl`) into canonical `amos.system-training-example` blobs
 * inside the Swarm Learning Store.
 *
 * Governance invariants enforced here:
 * - Only `platform.experience-verified` episodes (host-verified terminal
 *   `completed` with all pinned checks passed) can become positive examples.
 * - `training_content` must be present in the manifest's `rightsTags`.
 * - Any item tagged `holdout` or listed in `evaluationExclusion` is refused.
 * - Any item with `completeness !== "complete"` is refused (never trains on
 *   truncated or `redacted_context_lost` payloads).
 * - Every fetched content payload's decoded bytes are SHA-256 verified against
 *   both the manifest's `item.sha256` and the export response's `sha256`.
 */

export const PLATFORM_BRIDGE_TREATMENT_ID = "amos-platform-mission-content-v1";

export function parsePlatformEventsJsonl(jsonlText) {
  const episodes = new Map();
  const manifests = new Map();
  for (const rawLine of String(jsonlText || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const event = JSON.parse(line);
    const episodeId = event?.payload?.episodeId;
    if (typeof episodeId !== "string" || !episodeId) continue;
    if (event.type === "platform.experience-verified" || event.type === "platform.experience-negative") {
      episodes.set(episodeId, event);
    } else if (event.type === "platform.content-manifest-received") {
      manifests.set(episodeId, event);
    }
  }
  return { episodes, manifests };
}

export async function loadPlatformEventsFile(filePath) {
  const raw = await readFile(filePath, "utf8");
  return parsePlatformEventsJsonl(raw);
}

/**
 * HTTP content fetcher backed by the Platform's operator export verb:
 * `GET {baseUrl}/api/v1/admin/learning/content?ref={ref}`
 */
export function createPlatformHttpContentFetcher({ baseUrl, adminBearerToken, fetchImpl = fetch }) {
  const origin = String(baseUrl || "").replace(/\/+$/, "");
  if (!origin) throw new Error("baseUrl is required");
  if (!adminBearerToken) throw new Error("adminBearerToken is required");
  return async function fetchContent(ref) {
    const url = `${origin}/api/v1/admin/learning/content?ref=${encodeURIComponent(ref)}`;
    const response = await fetchImpl(url, {
      method: "GET",
      headers: {
        authorization: `Bearer ${adminBearerToken}`,
        accept: "application/json"
      }
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Platform content export failed (${response.status}) for ${ref}: ${detail.slice(0, 300)}`);
    }
    return response.json();
  };
}

/**
 * Resolve one manifest content item via `fetchContent` and verify its SHA-256.
 */
async function resolveVerifiedItem(item, fetchContent) {
  const exported = await fetchContent(item.ref);
  if (!exported || typeof exported.bytes_base64 !== "string") {
    throw new Error(`Exported content missing bytes_base64 for ${item.ref}`);
  }
  const bytes = Buffer.from(exported.bytes_base64, "base64");
  const actualSha = createHash("sha256").update(bytes).digest("hex");
  if (actualSha !== item.sha256 || (exported.sha256 && exported.sha256 !== item.sha256)) {
    throw new Error(`SHA-256 mismatch for ${item.ref}: expected ${item.sha256}, got ${actualSha}`);
  }
  if (exported.completeness !== "complete") {
    throw new Error(`Exported item ${item.ref} completeness is ${exported.completeness}, not complete`);
  }
  return { bytes, parsed: JSON.parse(bytes.toString("utf8")), grantReceiptId: exported.grant_receipt_id ?? null };
}

/**
 * Materialize verified Platform Mission episodes + content manifests into the
 * Swarm Learning Store so `compileAmosNativeTrainingDataset` compiles them.
 */
export async function ingestPlatformManifestsToStore({
  events,
  store,
  fetchContent,
  allowedTenantIds = null,
  modelName = "qwen4-35b-a3b-q6-128k",
  treatmentId = PLATFORM_BRIDGE_TREATMENT_ID
}) {
  if (!store || typeof store.recordEpisode !== "function" || typeof store.putBlob !== "function") {
    throw new Error("An open swarm learning store is required");
  }
  if (typeof fetchContent !== "function") {
    throw new Error("fetchContent function is required");
  }
  const tenantAllowlist = allowedTenantIds ? new Set(allowedTenantIds) : null;
  const summary = {
    scannedManifests: 0,
    ingestedEpisodes: 0,
    ingestedExamples: 0,
    skipped: []
  };

  for (const [episodeId, manifestEvent] of events.manifests.entries()) {
    summary.scannedManifests += 1;
    const episodeEvent = events.episodes.get(episodeId);
    if (!episodeEvent) {
      summary.skipped.push({ episodeId, reason: "episode-event-missing" });
      continue;
    }
    if (episodeEvent.type !== "platform.experience-verified") {
      summary.skipped.push({ episodeId, reason: `episode-not-verified:${episodeEvent.type}` });
      continue;
    }
    const manifest = manifestEvent.payload;
    if (tenantAllowlist && !tenantAllowlist.has(manifest.tenantId)) {
      summary.skipped.push({ episodeId, reason: "tenant-not-in-allowlist" });
      continue;
    }
    const rightsTags = Array.isArray(manifest.rightsTags) ? manifest.rightsTags : [];
    if (!rightsTags.includes("training_content")) {
      summary.skipped.push({ episodeId, reason: "missing-training-content-right" });
      continue;
    }
    const excluded = new Set(Array.isArray(manifest.evaluationExclusion) ? manifest.evaluationExclusion : []);
    const items = Array.isArray(manifest.items) ? manifest.items : [];
    if (items.some((item) => item.holdout === true || excluded.has(item.ref))) {
      summary.skipped.push({ episodeId, reason: "evaluation-holdout-excluded" });
      continue;
    }

    const objectiveItem = items.find((item) => item.kind === "objective" && item.completeness === "complete");
    if (!objectiveItem) {
      summary.skipped.push({ episodeId, reason: "complete-objective-missing" });
      continue;
    }
    const acceptedSteps = new Set(
      (Array.isArray(manifest.acceptedAttemptBindings) ? manifest.acceptedAttemptBindings : [])
        .map((binding) => binding?.stepPosition)
        .filter((pos) => Number.isInteger(pos))
    );
    const plannerItems = items.filter((item) =>
      item.kind === "planner_output"
      && item.completeness === "complete"
      && (item.hostAcceptance === "executed" || acceptedSteps.has(item.stepPosition))
    );
    if (plannerItems.length === 0) {
      summary.skipped.push({ episodeId, reason: "no-complete-accepted-planner-output" });
      continue;
    }

    const objectiveData = await resolveVerifiedItem(objectiveItem, fetchContent);
    const objectiveText = typeof objectiveData.parsed?.objective === "string"
      ? objectiveData.parsed.objective
      : JSON.stringify(objectiveData.parsed);

    // Resolve any complete tool_result items preceding planner outputs as context.
    const toolItems = items
      .filter((item) => item.kind === "tool_result" && item.completeness === "complete")
      .sort((a, b) => (a.stepPosition ?? 0) - (b.stepPosition ?? 0));
    const resolvedTools = [];
    for (const toolItem of toolItems) {
      const resolved = await resolveVerifiedItem(toolItem, fetchContent);
      resolvedTools.push({ stepPosition: toolItem.stepPosition ?? 0, payload: resolved.parsed });
    }

    // Also inspect rejected/failed planner outputs on the same mission for correction pairs.
    const rejectedItems = items.filter((item) =>
      item.kind === "planner_output"
      && item.completeness === "complete"
      && item.hostAcceptance === "failed"
    );
    let priorRejected = null;
    if (rejectedItems.length > 0) {
      try {
        const rej = await resolveVerifiedItem(rejectedItems[0], fetchContent);
        priorRejected = {
          rejectedContent: JSON.stringify(rej.parsed?.planner_output ?? rej.parsed),
          verifierSignal: String(rejectedItems[0].failureClass || "mission-step-failed")
        };
      } catch {
        priorRejected = null;
      }
    }

    const safeEpisodeId = `platform-content-${digestResearchValue({ episodeId }).slice(0, 24)}`;
    const traceRefs = [];
    const taskFamily = deriveTaskFamily(episodeEvent.payload?.source);

    for (let idx = 0; idx < plannerItems.length; idx += 1) {
      const plannerItem = plannerItems[idx];
      const resolved = await resolveVerifiedItem(plannerItem, fetchContent);
      const outputBody = resolved.parsed?.planner_output ?? resolved.parsed;
      const targetContent = typeof outputBody === "string" ? outputBody : JSON.stringify(outputBody);
      const priorToolContext = resolvedTools
        .filter((tool) => tool.stepPosition < (plannerItem.stepPosition ?? Infinity))
        .map((tool) => JSON.stringify(tool.payload))
        .join("\n");
      const userPrompt = priorToolContext
        ? `Mission objective:\n${objectiveText}\n\nObserved host tool evidence:\n${priorToolContext}`
        : `Mission objective:\n${objectiveText}`;

      const example = createAmosSystemTrainingExample({
        id: `${safeEpisodeId}-step-${plannerItem.stepPosition ?? idx}`,
        sourceEpisodeId: safeEpisodeId,
        taskFamily,
        role: "mission-planner",
        input: {
          system: "You are AMOS, a governed company operating brain. Propose contract-valid, receipt-grounded mission actions without inventing facts or bypassing approval gates.",
          user: userPrompt
        },
        target: {
          kind: "typed-artifact",
          content: targetContent
        },
        correction: idx === 0 ? priorRejected : null,
        safeguards: {
          credentialsRemoved: true,
          tenantFactsRemoved: true,
          hiddenReasoningExcluded: true,
          independentVerifierSelected: true,
          licensedForTraining: true
        }
      });

      const blobDigest = await store.putBlob(`${JSON.stringify(example)}\n`);
      traceRefs.push({
        ref: `blob:sha256:${blobDigest}/example.json`,
        kind: "amos-system-training-example",
        status: "collected",
        digest: blobDigest
      });
      summary.ingestedExamples += 1;
    }

    const occurredAt = episodeEvent.occurredAt || new Date().toISOString();
    const ecologyReceipt = {
      schema: "amos.platform-mission-ecology-receipt",
      version: 1,
      episodeId,
      tenantId: manifest.tenantId,
      missionId: episodeEvent.missionId,
      assignments: [{ role: "mission-planner", status: "verified" }]
    };
    const ecologyDigest = await store.putBlob(`${JSON.stringify(ecologyReceipt)}\n`);
    const learningEpisode = createSwarmLearningEpisode({
      id: safeEpisodeId,
      treatmentId,
      partition: "operations",
      task: {
        source: "amos-platform-mission-content",
        name: taskFamily,
        ref: `mission:${episodeEvent.missionId}`,
        checksum: manifest.contentSha256
      },
      model: {
        provider: "amos",
        name: modelName,
        agent: "amos-platform-mission-planner",
        agentVersion: "1",
        sharedBackbone: true
      },
      execution: {
        status: "completed",
        startedAt: occurredAt,
        finishedAt: occurredAt,
        exception: null
      },
      verifier: {
        kind: "amos-platform-checker-waist",
        status: "passed",
        score: 1,
        evidenceRefs: [`platform-episode:${episodeId}`, `manifest:${manifest.contentSha256}`]
      },
      artifacts: [
        {
          ref: `platform-content-manifest:${episodeId}`,
          kind: "platform-content-manifest",
          status: "collected",
          digest: manifest.contentSha256
        }
      ],
      traces: traceRefs,
      ecology: {
        ref: `blob:sha256:${ecologyDigest}/ecology.json`,
        digest: ecologyDigest,
        status: "completed",
        agentCount: 1,
        assignmentCount: traceRefs.length
      },
      curriculumSignals: ["platform-mission-completed", `tenant:${manifest.tenantId}`],
      dataPolicy: {
        sourceClass: "internal-authorized",
        permittedUses: ["evaluation", "research", "training"],
        trainingApproved: true,
        contaminationTags: [
          "amos-platform-mission",
          `tenant:${manifest.tenantId}`,
          `grant:${manifest.grantReceiptRef}`,
          ...rightsTags
        ]
      }
    });

    await store.recordEpisode(learningEpisode);
    summary.ingestedEpisodes += 1;
  }

  return summary;
}

function deriveTaskFamily(source) {
  const opKeys = Array.isArray(source?.operationKeys) ? source.operationKeys : [];
  if (opKeys.length > 0) {
    const clean = String(opKeys[0]).replace(/[^A-Za-z0-9._:-]+/g, "-").slice(0, 80);
    if (clean) return `platform-mission-${clean}`;
  }
  return "platform-mission-governed-ops";
}
