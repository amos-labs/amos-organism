import { digest, immutable } from "./digest.ts";
import type { EventStore, OrganismEvent, OrganismEventProposal } from "./eventStore.ts";
import type { HostGate, HostReceipt } from "./host.ts";
import {
  StrategyGeneArchive,
  type GeneOutcome,
  type StrategyGene,
  type StrategyGeneSpec,
} from "./strategyGenes.ts";

export const BUSINESS_MEMORY_PROCEDURE_STORE_SCHEMA = "amos.business-memory-procedure-store" as const;
export const BUSINESS_MEMORY_PROCEDURE_SCHEMA = "amos.business-memory-procedure" as const;

export interface EvaluatedBusinessCase {
  readonly caseId: string;
  readonly before: boolean;
  readonly after: boolean;
}

export interface BusinessMemoryProcedureLineage {
  readonly sourceCaseId: string;
  readonly family: string;
  readonly evaluatedOn: readonly EvaluatedBusinessCase[];
  readonly pairedWins: number;
  readonly pairedLosses: number;
}

export interface HarvestedBusinessMemoryProcedure {
  readonly id: string;
  readonly schema: typeof BUSINESS_MEMORY_PROCEDURE_SCHEMA;
  readonly version: 1;
  readonly origin: string;
  readonly statement: string;
  readonly tags: readonly string[];
  readonly lineage: BusinessMemoryProcedureLineage;
  readonly digest: string;
}

export interface BusinessMemoryProcedureStore {
  readonly schema: typeof BUSINESS_MEMORY_PROCEDURE_STORE_SCHEMA;
  readonly version: 1;
  readonly origin: string;
  readonly modelId: string;
  readonly controlId: string;
  readonly manifestDigest: string;
  readonly pool: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly repairs: readonly unknown[];
  readonly candidateCount: number;
  readonly procedures: readonly HarvestedBusinessMemoryProcedure[];
  readonly rejected: readonly unknown[];
  readonly claimBoundary?: string;
  readonly digest: string;
}

export interface BusinessMemoryAdmissionSummary {
  readonly admittedGenes: readonly StrategyGene[];
  readonly recordedOutcomes: readonly GeneOutcome[];
  readonly skippedProcedures: readonly Readonly<{ id: string; reason: string }>[];
}

class VerifiedStoreHostGate implements HostGate {
  readonly #allowed = new Map<string, HostReceipt>();

  issue(receipt: HostReceipt): HostReceipt {
    const frozen = immutable(receipt);
    this.#allowed.set(frozen.id, frozen);
    return frozen;
  }

  verify(receipt: HostReceipt): boolean {
    const existing = this.#allowed.get(receipt.id);
    return existing !== undefined && digest(existing) === digest(receipt);
  }
}

/**
 * Validate a committed/harvested `amos.business-memory-procedure-store` artifact
 * before any gene admission is allowed:
 * - Never admits holdout-harvested stores (`pool === "holdout"` is refused).
 * - Recomputes the outer SHA-256 `digest` and each procedure's `digest`.
 */
export function validateBusinessMemoryProcedureStore(raw: unknown): BusinessMemoryProcedureStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("Business-memory procedure store must be a JSON object");
  }
  const store = raw as BusinessMemoryProcedureStore;
  if (store.schema !== BUSINESS_MEMORY_PROCEDURE_STORE_SCHEMA || store.version !== 1) {
    throw new Error(`Unsupported business-memory procedure store schema: ${String(store.schema)}`);
  }
  if (store.pool === "holdout") {
    throw new Error("Holdout-pool business-memory stores can never admit strategy genes");
  }
  if (typeof store.digest !== "string" || !/^[0-9a-f]{64}$/.test(store.digest)) {
    throw new Error("Business-memory procedure store is missing a valid SHA-256 digest");
  }
  const { digest: declaredDigest, ...body } = store as unknown as Record<string, unknown>;
  if (digest(body) !== declaredDigest) {
    throw new Error("Business-memory procedure store digest does not match its contents");
  }
  if (!Array.isArray(store.procedures)) {
    throw new Error("Business-memory procedure store procedures must be an array");
  }
  for (const proc of store.procedures) {
    if (!proc || typeof proc !== "object" || proc.schema !== BUSINESS_MEMORY_PROCEDURE_SCHEMA || proc.version !== 1) {
      throw new Error(`Invalid business-memory procedure entry: ${String((proc as { id?: unknown })?.id)}`);
    }
    const { digest: procDigest, ...procBody } = proc as unknown as Record<string, unknown>;
    if (digest(procBody) !== procDigest) {
      throw new Error(`Business-memory procedure ${proc.id} digest does not match its contents`);
    }
  }
  return store;
}

/**
 * Select the single strongest verified procedure per family across one or more
 * verified development stores (`pairedWins > 0`, `pairedLosses === 0`, sorted
 * lexicographically by post-pass count, paired wins, and id) so snapshot
 * consumers receive non-redundant high-signal guidance.
 */
export function selectBestProceduresAcrossStores(
  stores: readonly BusinessMemoryProcedureStore[],
  deduplicateByFamily = true,
): readonly Readonly<{ store: BusinessMemoryProcedureStore; procedure: HarvestedBusinessMemoryProcedure }>[] {
  const candidates: Array<{
    store: BusinessMemoryProcedureStore;
    procedure: HarvestedBusinessMemoryProcedure;
    afterPasses: number;
  }> = [];

  for (const store of stores) {
    validateBusinessMemoryProcedureStore(store);
    for (const procedure of store.procedures) {
      const lineage = procedure.lineage;
      if (
        !lineage
        || !Array.isArray(lineage.evaluatedOn)
        || lineage.evaluatedOn.length === 0
        || !Number.isInteger(lineage.pairedWins)
        || lineage.pairedWins <= 0
        || !Number.isInteger(lineage.pairedLosses)
        || lineage.pairedLosses !== 0
      ) {
        continue;
      }
      const afterPasses = lineage.evaluatedOn.filter((c) => c.after === true).length;
      candidates.push({ store, procedure, afterPasses });
    }
  }

  candidates.sort((left, right) =>
    right.afterPasses - left.afterPasses
    || right.procedure.lineage.pairedWins - left.procedure.lineage.pairedWins
    || left.procedure.id.localeCompare(right.procedure.id)
  );

  if (!deduplicateByFamily) {
    return immutable(candidates.map(({ store, procedure }) => ({ store, procedure })));
  }

  const byFamily = new Map<string, { store: BusinessMemoryProcedureStore; procedure: HarvestedBusinessMemoryProcedure }>();
  for (const item of candidates) {
    if (!byFamily.has(item.procedure.lineage.family)) {
      byFamily.set(item.procedure.lineage.family, { store: item.store, procedure: item.procedure });
    }
  }
  return immutable(
    [...byFamily.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, entry]) => entry),
  );
}

export function strategyGeneSpecFromBusinessMemoryProcedure(
  procedure: HarvestedBusinessMemoryProcedure,
  store: BusinessMemoryProcedureStore,
): StrategyGeneSpec {
  const family = safeSlug(procedure.lineage.family);
  const tags = Array.isArray(procedure.tags)
    ? [...new Set(procedure.tags.map((t) => safeSlug(String(t))).filter(Boolean))].sort()
    : [];
  const cleanStatement = procedure.statement.trim().replace(/\.+$/, "");
  return {
    name: `business-memory-${family}`,
    preconditions: {
      phases: ["execute", "plan", "verify"],
      artifactClasses: ["company-record", "decision-evaluation", "tool-call"],
      failureModes: [family],
      toolFamilies: tags.length > 0 ? tags : ["company-memory"],
    },
    rolePolicy: {
      planner: ["evaluate-policy", "query-records", "verify-revision"],
      verifier: ["check-as-of-revision", "check-scope-boundary"],
    },
    retrievalRecipe: [
      `Inspect current scopes and revision timestamps for ${family}.`,
      "Resolve the record or policy revision in effect on the target date before computing values or decisions.",
    ],
    procedure: [cleanStatement],
    stopConditions: [
      "The cited revision or scope rule directly supports the returned decision or value.",
    ],
    rightsTags: ["amos-owned", "internal-authorized", "strategy_learning"],
    contaminationTags: [
      `amos-business-memory:${store.origin}:${family}`,
      `exclude-eval:business-memory-development:${store.manifestDigest.slice(0, 16)}`,
    ],
  };
}

/**
 * Idempotently admit verified development-harvested Business Memory procedures
 * into an organism `EventStore` as `StrategyGene`s and record their host-graded
 * `evaluatedOn` verdicts as `gene.outcome-recorded` events.
 */
export function admitVerifiedBusinessMemoryGenes(options: {
  readonly eventStore: EventStore;
  readonly stores: readonly BusinessMemoryProcedureStore[];
  readonly deduplicateByFamily?: boolean;
}): BusinessMemoryAdmissionSummary {
  const gate = new VerifiedStoreHostGate();
  // Keep a separate replay/verification archive without direct store ownership
  // so every appended event uses appendIdempotent cleanly on re-runs.
  const archive = new StrategyGeneArchive(gate, null);
  archive.replay(options.eventStore.events());

  const selected = selectBestProceduresAcrossStores(
    options.stores,
    options.deduplicateByFamily ?? true,
  );
  const selectedIds = new Set(selected.map(({ procedure }) => procedure.id));
  const skippedProcedures: Array<{ id: string; reason: string }> = [];
  for (const store of options.stores) {
    for (const proc of store.procedures) {
      if (!selectedIds.has(proc.id)) {
        const invalid = !proc.lineage || proc.lineage.pairedWins <= 0 || proc.lineage.pairedLosses !== 0;
        skippedProcedures.push({
          id: proc.id,
          reason: invalid ? "unverified-or-regressing-lineage" : "superseded-by-stronger-family-gene",
        });
      }
    }
  }

  const admittedGenes: StrategyGene[] = [];
  const recordedOutcomes: GeneOutcome[] = [];

  for (const { store, procedure } of selected) {
    const spec = strategyGeneSpecFromBusinessMemoryProcedure(procedure, store);
    const issuedAt = canonicalIsoTimestamp(store.completedAt);
    const missionId = `business-memory:${store.controlId}:${procedure.id}`;
    const evidenceRefs = [
      `manifest:${store.manifestDigest}`,
      `store:${store.digest}`,
      `procedure:${procedure.digest}`,
      `source-case:${procedure.lineage.sourceCaseId}`,
    ];
    const approvalReceipt = gate.issue({
      id: `bm-gene-approved-${procedure.digest.slice(0, 24)}`,
      missionId,
      kind: "gene-approved",
      issuedAt,
      payloadDigest: digest({ procedureDigest: procedure.digest, storeDigest: store.digest, evidenceRefs }),
      authority: "host",
    });

    const gene = archive.register(spec, [], approvalReceipt, {
      candidateId: `bm_candidate_${procedure.digest.slice(0, 24)}`,
      evidenceRefs,
    });
    appendIdempotent(options.eventStore, {
      id: `gene:admitted:${gene.id}`,
      type: "gene.admitted",
      missionId,
      occurredAt: issuedAt,
      authority: "host",
      hostReceiptId: approvalReceipt.id,
      payload: {
        geneId: gene.id,
        gene,
        candidateId: `bm_candidate_${procedure.digest.slice(0, 24)}`,
        evidenceRefs,
      },
    });
    admittedGenes.push(gene);

    for (const evaluated of procedure.lineage.evaluatedOn) {
      const caseMissionId = `business-memory:${store.controlId}:${evaluated.caseId}`;
      const passed = evaluated.after === true;
      const verificationReceipt = gate.issue({
        id: `bm-verify-${procedure.id}-${safeSlug(evaluated.caseId)}`,
        missionId: caseMissionId,
        kind: "official-verification",
        issuedAt,
        payloadDigest: digest({
          manifestDigest: store.manifestDigest,
          procedureDigest: procedure.digest,
          caseId: evaluated.caseId,
          before: evaluated.before,
          after: evaluated.after,
        }),
        authority: "host",
      });
      const outcome = archive.recordOutcome(
        {
          geneId: gene.id,
          missionId: caseMissionId,
          verifiedQuality: passed ? 1 : 0,
          fitnessVested: passed && !evaluated.before ? 1 : 0,
          verifierOutcome: passed ? "pass" : "fail",
        },
        verificationReceipt,
      );
      appendIdempotent(options.eventStore, {
        id: `gene:outcome:${caseMissionId}:${gene.id}:${verificationReceipt.id}`,
        type: "gene.outcome-recorded",
        missionId: caseMissionId,
        occurredAt: issuedAt,
        authority: "host",
        hostReceiptId: verificationReceipt.id,
        payload: { outcome },
      });
      recordedOutcomes.push(outcome);
    }
  }

  return immutable({
    admittedGenes,
    recordedOutcomes,
    skippedProcedures,
  });
}

function appendIdempotent(store: EventStore, proposal: OrganismEventProposal): OrganismEvent {
  const existing = store.get(proposal.id);
  if (existing === undefined) return store.append(proposal);
  if (
    existing.type !== proposal.type
    || existing.missionId !== proposal.missionId
    || existing.authority !== proposal.authority
    || digest(existing.payload) !== digest(proposal.payload)
  ) {
    throw new Error(`Conflicting organism event retry: ${proposal.id}`);
  }
  return existing;
}

function canonicalIsoTimestamp(raw: string): string {
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime())) {
    throw new Error(`Invalid timestamp in business-memory store: ${raw}`);
  }
  return date.toISOString();
}

function safeSlug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "general";
}
