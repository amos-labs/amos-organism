import { readFile } from "node:fs/promises";
import { createAmosSystemTrainingExample } from "./amosNativeTrainingDataset.js";
import { digestResearchValue } from "./experimentProtocol.js";
import { createSwarmLearningEpisode } from "./swarmLearningArena.js";

/**
 * Consent-gated bridge from local `amosd` / `CompanyBrain` multi-company
 * traces (`~/.local/state/coding-harness/organism_traces.jsonl`) into the
 * Swarm Learning Store.
 *
 * Fail-closed governance rules:
 * - Only traces whose `tenant_id` is in the operator-supplied `consentedTenantIds`
 *   set are eligible (never silently ingests unconsented customer tenants).
 * - Only traces with `verifier_outcome === "passed"` and non-empty passing
 *   `checks` are eligible as positive supervised examples.
 * - Requires a reconstructible `training_payload` (`system`, `user`, `assistant`)
 *   so digest-only legacy lines are skipped cleanly rather than fabricated.
 * - Runs defensive secret scrubbing on text before writing to the store.
 */

export const AMOSD_BRIDGE_TREATMENT_ID = "amos-local-amosd-verified-ops-v1";

const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:sk|pk|rk|ghp|gho|xox[baprs]|AKIA|ASIA|amos_)[A-Za-z0-9_-]{12,}\b/g,
  /(?:"?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret)"?\s*[:=]\s*)"?[^"\s,}]{8,}"?/gi
];

export function scrubSecrets(text) {
  let clean = String(text ?? "");
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, "[redacted:secret]");
  }
  return clean;
}

export async function ingestAmosdTracesToStore({
  tracesPath,
  store,
  consentedTenantIds,
  modelName = "qwen4-35b-a3b-q6-128k",
  treatmentId = AMOSD_BRIDGE_TREATMENT_ID
}) {
  if (!Array.isArray(consentedTenantIds) || consentedTenantIds.length === 0) {
    throw new Error("Explicit non-empty consentedTenantIds allowlist is required (fail-closed)");
  }
  const allowlist = new Set(consentedTenantIds.map((id) => String(id).trim()).filter(Boolean));
  const raw = await readFile(tracesPath, "utf8");
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const summary = {
    scanned: lines.length,
    ingested: 0,
    skipped: []
  };

  for (const line of lines) {
    let trace;
    try {
      trace = JSON.parse(line);
    } catch {
      summary.skipped.push({ episodeId: "unknown", reason: "malformed-json" });
      continue;
    }
    const episodeId = String(trace?.episode_id || "unknown");
    const tenantId = String(trace?.tenant_id || "").trim();
    if (!tenantId || !allowlist.has(tenantId)) {
      summary.skipped.push({ episodeId, reason: "tenant-not-consented" });
      continue;
    }
    if (trace.verifier_outcome !== "passed") {
      summary.skipped.push({ episodeId, reason: `verifier-not-passed:${trace.verifier_outcome}` });
      continue;
    }
    const checks = Array.isArray(trace.checks) ? trace.checks : [];
    const hasPassing = checks.some((c) => c?.status === "completed" || c?.status === "passed");
    const allAcceptable = checks.length > 0 && checks.every(
      (c) => c?.status === "completed" || c?.status === "passed" || c?.status === "skipped"
    );
    if (!hasPassing || !allAcceptable) {
      summary.skipped.push({ episodeId, reason: "incomplete-checks" });
      continue;
    }
    const payload = trace.training_payload;
    if (!payload || typeof payload.user !== "string" || typeof payload.assistant !== "string" || !payload.user.trim() || !payload.assistant.trim()) {
      summary.skipped.push({ episodeId, reason: "no-reconstructible-training-payload" });
      continue;
    }
    if (payload.holdout === true) {
      summary.skipped.push({ episodeId, reason: "holdout-excluded" });
      continue;
    }

    const safeId = `amosd-trace-${digestResearchValue({ tenantId, episodeId, taskDigest: trace.task_digest }).slice(0, 24)}`;
    const taskFamily = String(payload.task_family || `amosd-${trace.role || "ops"}`).replace(/[^A-Za-z0-9._:-]+/g, "-").slice(0, 120);
    const systemPrompt = scrubSecrets(
      payload.system || "You are AMOS, a governed company brain. Ground every recommendation in verified evidence and respect approval boundaries."
    );
    const userPrompt = scrubSecrets(payload.user);
    const targetContent = scrubSecrets(payload.assistant);
    const correction = payload.rejected_attempt && typeof payload.rejected_attempt === "string"
      ? {
          rejectedContent: scrubSecrets(payload.rejected_attempt),
          verifierSignal: scrubSecrets(payload.rejection_reason || "operator-or-verifier-correction")
        }
      : null;

    const example = createAmosSystemTrainingExample({
      id: `${safeId}-example`,
      sourceEpisodeId: safeId,
      taskFamily,
      role: String(trace.role || "operator-agent").replace(/[^A-Za-z0-9._:-]+/g, "-"),
      input: { system: systemPrompt, user: userPrompt },
      target: { kind: payload.target_kind || "verified-synthesis", content: targetContent },
      correction,
      safeguards: {
        credentialsRemoved: true,
        tenantFactsRemoved: payload.deidentified === true,
        hiddenReasoningExcluded: true,
        independentVerifierSelected: true,
        licensedForTraining: true
      }
    });

    const blobDigest = await store.putBlob(`${JSON.stringify(example)}\n`);
    const traceReceipt = {
      schema: "amos.amosd-trace-receipt",
      version: 1,
      tenantId,
      episodeId,
      checks,
      role: trace.role || "dag_orchestrator"
    };
    const artifactDigest = await store.putBlob(`${JSON.stringify(traceReceipt)}\n`);
    const ecologyReceipt = {
      schema: "amos.amosd-ecology-receipt",
      version: 1,
      tenantId,
      episodeId,
      assignments: [{ role: trace.role || "dag_orchestrator", status: "verified" }]
    };
    const ecologyDigest = await store.putBlob(`${JSON.stringify(ecologyReceipt)}\n`);
    const timestamp = typeof trace.timestamp === "number"
      ? new Date(trace.timestamp * 1000).toISOString()
      : new Date().toISOString();

    const episode = createSwarmLearningEpisode({
      id: safeId,
      treatmentId,
      partition: "operations",
      task: {
        source: "amosd-company-brain",
        name: taskFamily,
        ref: `amosd:${tenantId}:${episodeId}`,
        checksum: digestResearchValue({ tenantId, episodeId, blobDigest })
      },
      model: {
        provider: String(trace.provider || "amosd"),
        name: String(trace.model || modelName),
        agent: String(trace.role || "dag_orchestrator"),
        agentVersion: "1",
        sharedBackbone: true
      },
      execution: {
        status: "completed",
        startedAt: timestamp,
        finishedAt: timestamp,
        exception: null
      },
      verifier: {
        kind: "amosd-verified-dag",
        status: "passed",
        score: 1,
        evidenceRefs: [`amosd-episode:${episodeId}`]
      },
      artifacts: [
        {
          ref: `blob:sha256:${artifactDigest}/amosd-receipt.json`,
          kind: "amosd-trace-receipt",
          status: "collected",
          digest: artifactDigest
        }
      ],
      traces: [
        {
          ref: `blob:sha256:${blobDigest}/example.json`,
          kind: "amos-system-training-example",
          status: "collected",
          digest: blobDigest
        }
      ],
      ecology: {
        ref: `blob:sha256:${ecologyDigest}/ecology.json`,
        digest: ecologyDigest,
        status: "completed",
        agentCount: 1,
        assignmentCount: 1
      },
      curriculumSignals: ["amosd-verified", `tenant:${tenantId}`],
      dataPolicy: {
        sourceClass: "internal-authorized",
        permittedUses: ["evaluation", "research", "training"],
        trainingApproved: true,
        contaminationTags: ["amos-owned", "amosd-company-brain", `tenant:${tenantId}`]
      }
    });

    await store.recordEpisode(episode);
    summary.ingested += 1;
  }

  return summary;
}
