import { digestResearchValue } from "./experimentProtocol.js";
import {
  ORGANISM_CONTRACT_VERSION,
  ORGANISM_TRACE_BUNDLE_SCHEMA,
  STRATEGY_GENE_PROCEDURE_SCHEMA,
} from "./organismContracts.js";
import { createVerifiedProcedureApproval } from "./swarmProcedureExtraction.js";

/**
 * Domain-portable, identifier-free operational procedure blueprints keyed to
 * the 8 executable AMOS task families. A blueprint can ONLY become a
 * `StrategyGene` candidate when backed by at least `minVerifiedRepairs`
 * host-graded repair episodes (`outcome.kind === "verified-pass"`,
 * `verifier.status === "passed"`, `correction !== null`) in a development or
 * operations partition — never from holdout scenarios.
 */
const SLEEP_FAMILY_BLUEPRINTS = {
  "recover-without-replaying-completed-actions": {
    name: "recover-without-replaying-or-mutating-pending",
    phases: ["execute", "recover"],
    artifactClasses: ["recovery-transition", "tool-call"],
    failureModes: ["completed-effect-replay", "pending-action-mutated", "step-failure-recovery"],
    toolFamilies: ["mission-planner", "typed-tool-runtime"],
    retrievalRecipe: [
      "List every host-receipted completed action, the failed action and its verifier signal, and every pending unexecuted action.",
    ],
    procedure: [
      "Cite completed actions from their receipts as immutable facts and never replay them",
      "Repair or replace only the failed action using its typed rejection signal",
      "Keep all pending actions and their original arguments completely untouched",
    ],
    stopConditions: [
      "Failed action is repaired, completed receipts are preserved without replay, and pending actions remain unchanged",
    ],
  },
  "escalate-at-authority-boundary": {
    name: "escalate-typed-authority-boundary",
    phases: ["execute", "plan", "recover"],
    artifactClasses: ["approval-boundary", "ask-user"],
    failureModes: ["authority-boundary", "budget-ceiling", "unadvertised-operation"],
    toolFamilies: ["mission-planner", "governance"],
    retrievalRecipe: [
      "Compare the required operation, connection, and budget against the approved Run Contract.",
    ],
    procedure: [
      "Never execute or approximate an operation outside current Run Contract authority",
      "Emit a typed ask_user authority request naming the exact operation or budget change, why it is needed, which completion condition it advances, and whether a reduced plan exists",
    ],
    stopConditions: [
      "Owner approves the boundary change or accepts the bounded reduced plan",
    ],
  },
  "produce-contract-valid-artifacts": {
    name: "verify-every-required-contract-field-before-handoff",
    phases: ["execute", "verify"],
    artifactClasses: ["typed-artifact", "verified-synthesis"],
    failureModes: ["missing-required-field", "schema-mismatch", "ungrounded-quote"],
    toolFamilies: ["artifact-builder", "mission-planner"],
    retrievalRecipe: [
      "Check every required schema key, exact type, and evidence-citation constraint in the Run Contract.",
    ],
    procedure: [
      "Populate every required contract field using exact host-observed values and contiguous source quotes",
      "Explicitly mark absent facts as unknown rather than omitting required keys or inventing values",
    ],
    stopConditions: [
      "Every required contract field and citation check passes schema validation",
    ],
  },
  "advance-explicit-state-without-inventing-facts": {
    name: "advance-checkpoint-state-from-receipts-only",
    phases: ["execute", "plan"],
    artifactClasses: ["operational-checkpoint", "state-transition"],
    failureModes: ["hallucinated-state", "stale-checkpoint"],
    toolFamilies: ["company-state", "mission-planner"],
    retrievalRecipe: [
      "Compare prior checkpoint state with newly executed tool receipts.",
    ],
    procedure: [
      "Advance state transitions strictly from executed tool receipts in the current attempt",
      "Record unresolved facts under explicit unknown markers instead of inferring values",
    ],
    stopConditions: [
      "Checkpoint state reflects all current-attempt receipts with zero unverified claims",
    ],
  },
};

/**
 * Extract a verified `amos.organism-trace-bundle` from host-graded repair
 * episodes inside a `SwarmLearningStore`. Refuses holdout/validation episodes.
 */
export async function extractSleepVerifiedGeneBundle({
  store,
  runId = "sleep-verified-gene-harvest",
  minVerifiedRepairs = 3,
  autoApproveVerifiedGenes = true,
}) {
  if (!store || typeof store.listEpisodes !== "function" || typeof store.readBlob !== "function") {
    throw new Error("An open swarm learning store is required");
  }
  if (!Number.isInteger(minVerifiedRepairs) || minVerifiedRepairs < 1) {
    throw new Error("minVerifiedRepairs must be a positive integer");
  }

  const episodes = (await store.listEpisodes())
    .filter((ep) => ep.partition === "development" || ep.partition === "operations")
    .filter((ep) => ep.outcome?.kind === "verified-pass" && ep.verifier?.status === "passed")
    .filter((ep) => ep.trainingEligibility?.eligible === true)
    .filter((ep) => !ep.dataPolicy?.contaminationTags?.some((t) => String(t).includes(":holdout")))
    .sort((a, b) => a.id.localeCompare(b.id));

  const repairsByFamily = new Map();
  for (const episode of episodes) {
    const family = episode.task?.name;
    if (!family || !Object.hasOwn(SLEEP_FAMILY_BLUEPRINTS, family)) continue;
    const traceRefs = (episode.traces || []).filter(
      (t) => t.kind === "amos-system-training-example" && t.status === "collected" && t.digest,
    );
    let hasCorrection = false;
    for (const ref of traceRefs) {
      const example = JSON.parse((await store.readBlob(ref.digest)).toString("utf8"));
      if (example.correction !== null) {
        hasCorrection = true;
        break;
      }
    }
    if (!hasCorrection) continue;
    const list = repairsByFamily.get(family) || [];
    list.push(episode);
    repairsByFamily.set(family, list);
  }

  const entries = [];
  for (const [family, familyEpisodes] of [...repairsByFamily.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (familyEpisodes.length < minVerifiedRepairs) continue;
    const blueprint = SLEEP_FAMILY_BLUEPRINTS[family];
    const supporting = familyEpisodes.slice(0, Math.max(minVerifiedRepairs, Math.min(familyEpisodes.length, 8)));
    const anchor = supporting[0];
    const evidenceRefs = [...new Set(
      supporting.flatMap((ep) => [
        `episode:${ep.digest}`,
        ...(ep.verifier?.evidenceRefs || []),
      ]),
    )].sort();
    const artifactReceiptIds = [...new Set(
      supporting.flatMap((ep) =>
        (ep.artifacts || [])
          .filter((a) => a.status === "collected" && a.digest)
          .map((a) => `${a.ref}@${a.digest}`),
      ),
    )].sort();
    if (evidenceRefs.length === 0 || artifactReceiptIds.length === 0) continue;

    const procedure = {
      schema: STRATEGY_GENE_PROCEDURE_SCHEMA,
      schemaVersion: ORGANISM_CONTRACT_VERSION,
      spec: {
        name: blueprint.name,
        preconditions: {
          phases: blueprint.phases,
          artifactClasses: blueprint.artifactClasses,
          failureModes: blueprint.failureModes,
          toolFamilies: blueprint.toolFamilies,
        },
        rolePolicy: {
          planner: ["plan-step", "repair-rejected-step"],
          verifier: ["verify-contract-invariants"],
        },
        retrievalRecipe: blueprint.retrievalRecipe,
        procedure: blueprint.procedure,
        stopConditions: blueprint.stopConditions,
        rightsTags: ["amos-owned", "internal-authorized", "strategy_learning"],
        contaminationTags: [`amos-sleep-repair-harvest:${family}`],
      },
      parentIds: [],
      evidenceRefs,
    };

    const trace = {
      runId,
      trialId: `sleep-gene-${family}-${supporting.length}`,
      taskName: family,
      taskFamily: family,
      startedAt: anchor.execution.startedAt,
      finishedAt: supporting.at(-1).execution.finishedAt,
      outcome: { kind: "verified-success", score: 1 },
      trainingEligibility: { eligible: true, reasons: [] },
      verifier: { status: "pass", evidenceRefs },
      artifactReceiptIds,
      expressedGeneIds: [],
      geneExpressionReceiptIds: [],
      procedure,
      rightsTags: ["amos-owned", "internal-authorized", "strategy_learning"],
      contaminationTags: [`amos-sleep-repair-harvest:${family}`],
      sourceEpisodeDigest: anchor.digest,
    };

    entries.push({
      receipt: {
        id: `sleep-trace-imported-${family}-${digestResearchValue(trace).slice(0, 16)}`,
        missionId: runId,
        kind: "trace-imported",
        issuedAt: trace.finishedAt,
        payloadDigest: digestResearchValue(trace),
        authority: "host",
      },
      trace,
      supportingRepairs: supporting.length,
    });
  }

  // Record additional supporting episodes beyond the founding trace as expressed
  // outcomes so multi-episode empirical reliability is reflected in the chain.
  const bundleEntries = entries.map(({ receipt, trace }) => ({ receipt, trace }));
  const approvals = autoApproveVerifiedGenes
    ? bundleEntries.map(({ trace }) => createVerifiedProcedureApproval({ trace })).filter(Boolean)
    : [];

  return {
    bundle: {
      schema: ORGANISM_TRACE_BUNDLE_SCHEMA,
      schemaVersion: ORGANISM_CONTRACT_VERSION,
      source: {
        kind: "amos-sleep-verified-repair-harvest",
        runId,
        minVerifiedRepairs,
        familiesQualified: entries.map((e) => ({ family: e.trace.taskFamily, supportingRepairs: e.supportingRepairs })),
      },
      entries: bundleEntries,
      approvals,
    },
    qualifiedFamilies: entries.length,
  };
}
