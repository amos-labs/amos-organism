import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { digest } from "../src/digest.ts";
import { FileEventStore, type EventStore, type OrganismEvent, type OrganismEventProposal } from "../src/eventStore.ts";
import type { HostGate, HostReceipt } from "../src/host.ts";
import { StrategyGeneArchive } from "../src/strategyGenes.ts";
import { TraceIntake, type AmosAwsTrace } from "../src/traceIntake.ts";
import {
  ORGANISM_CONTRACT_VERSION,
  ORGANISM_TRACE_BUNDLE_SCHEMA,
} from "../src/contracts.ts";

interface TraceBundle {
  readonly schema: typeof ORGANISM_TRACE_BUNDLE_SCHEMA;
  /** Current bundles carry `schemaVersion`; bundles exported before the contract
   * rename carry `version`. Both mean the same contract version. */
  readonly schemaVersion?: typeof ORGANISM_CONTRACT_VERSION;
  readonly version?: typeof ORGANISM_CONTRACT_VERSION;
  readonly source: Readonly<Record<string, unknown>>;
  readonly entries: readonly {
    readonly receipt: HostReceipt;
    readonly trace: AmosAwsTrace;
  }[];
  readonly approvals?: readonly {
    readonly trialId: string;
    readonly receipt: HostReceipt;
  }[];
}

export function isSupportedTraceBundle(bundle: TraceBundle): boolean {
  if (bundle.schema !== ORGANISM_TRACE_BUNDLE_SCHEMA) return false;
  const version = bundle.schemaVersion ?? bundle.version;
  return version === ORGANISM_CONTRACT_VERSION
    && (bundle.schemaVersion === undefined || bundle.version === undefined
      || bundle.schemaVersion === bundle.version);
}

class BundleGate implements HostGate {
  readonly #receipts = new Map<string, HostReceipt>();

  constructor(receipts: readonly HostReceipt[]) {
    for (const receipt of receipts) this.#receipts.set(receipt.id, receipt);
  }

  allow(receipt: HostReceipt): HostReceipt {
    this.#receipts.set(receipt.id, receipt);
    return receipt;
  }

  verify(receipt: HostReceipt): boolean {
    return JSON.stringify(this.#receipts.get(receipt.id)) === JSON.stringify(receipt);
  }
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

const [inputArgument, outputArgument] = process.argv.slice(2);
if (!inputArgument || !outputArgument) {
  throw new Error("Usage: node scripts/importTraceBundle.ts INPUT.json OUTPUT.jsonl");
}
const input = resolve(inputArgument);
const output = resolve(outputArgument);
const bundle = JSON.parse(readFileSync(input, "utf8")) as TraceBundle;
if (!isSupportedTraceBundle(bundle)) {
  throw new Error("Unsupported trace bundle");
}
for (const entry of bundle.entries) {
  if (entry.receipt.kind !== "trace-imported" || entry.receipt.payloadDigest !== digest(entry.trace)) {
    throw new Error(`Trace bundle digest mismatch for ${entry.trace.trialId}`);
  }
}

const gate = new BundleGate([
  ...bundle.entries.map((entry) => entry.receipt),
  ...(bundle.approvals ?? []).map((approval) => approval.receipt),
]);
const store = new FileEventStore(output);
const genes = new StrategyGeneArchive(gate);
genes.replay(store.events());
const intake = new TraceIntake(gate, store, genes);
const results = bundle.entries.map((entry) => intake.ingest(entry.trace, entry.receipt));
let recordedOutcomes = 0;

for (const [index, result] of results.entries()) {
  const entry = bundle.entries[index];
  if (!entry) continue;
  const { trace } = entry;

  if (result.geneCandidate !== null) {
    const approval = bundle.approvals?.find((item) => item.trialId === trace.trialId);
    if (approval) {
      const expectedApprovalDigest = digest({
        candidateId: result.geneCandidate.id,
        evidenceRefs: result.geneCandidate.evidenceRefs,
      });
      if (
        approval.receipt.kind !== "gene-approved" ||
        approval.receipt.payloadDigest !== expectedApprovalDigest
      ) {
        throw new Error(`Gene approval digest mismatch for ${trace.trialId}`);
      }
      const admitted = intake.admit(result.geneCandidate, approval.receipt);
      // Record the founding host-verified outcome that proved this candidate so
      // read-only snapshot replay publishes the gene with real verified evidence.
      if (
        result.classification === "verified"
        && trace.outcome.kind === "verified-success"
        && trace.verifier?.status === "pass"
        && trace.verifier.evidenceRefs.length > 0
      ) {
        const quality = Math.max(0, Math.min(1, Number(trace.outcome.score ?? 1)));
        const verificationReceipt = gate.allow({
          id: `trace-verified-outcome-${approval.receipt.id}`,
          missionId: trace.runId,
          kind: "official-verification",
          issuedAt: trace.finishedAt,
          payloadDigest: digest({
            geneId: admitted.id,
            trialId: trace.trialId,
            verifierEvidenceRefs: trace.verifier.evidenceRefs,
            score: quality,
          }),
          authority: "host",
        });
        const outcome = genes.recordOutcome(
          {
            geneId: admitted.id,
            missionId: trace.runId,
            verifiedQuality: quality,
            fitnessVested: quality,
            verifierOutcome: "pass",
          },
          verificationReceipt,
        );
        appendIdempotent(store, {
          id: `gene:outcome:${trace.runId}:${admitted.id}:${verificationReceipt.id}`,
          type: "gene.outcome-recorded",
          missionId: trace.runId,
          occurredAt: trace.finishedAt,
          authority: "host",
          hostReceiptId: verificationReceipt.id,
          payload: { outcome },
        });
        recordedOutcomes += 1;
      }
    }
  }

  // Settle any already-admitted genes expressed on this trace.
  const expressedIds = [...new Set(trace.expressedGeneIds ?? [])].sort();
  for (const geneId of expressedIds) {
    const known = genes.list().some((g) => g.id === geneId);
    if (!known) continue;
    const verifierOutcome = result.classification === "verified"
      ? "pass" as const
      : trace.outcome.kind === "verified-failure"
        ? "fail" as const
        : "uncredited" as const;
    const quality = verifierOutcome === "pass"
      ? Math.max(0, Math.min(1, Number(trace.outcome.score ?? 1)))
      : 0;
    const verificationReceipt = gate.allow({
      id: `trace-expressed-outcome-${entry.receipt.id}-${geneId}`,
      missionId: trace.runId,
      kind: "official-verification",
      issuedAt: trace.finishedAt,
      payloadDigest: digest({
        geneId,
        trialId: trace.trialId,
        verifierOutcome,
        score: quality,
      }),
      authority: "host",
    });
    const outcome = genes.recordOutcome(
      {
        geneId,
        missionId: trace.runId,
        verifiedQuality: quality,
        fitnessVested: quality,
        verifierOutcome,
      },
      verificationReceipt,
    );
    appendIdempotent(store, {
      id: `gene:outcome:${trace.runId}:${geneId}:${verificationReceipt.id}`,
      type: "gene.outcome-recorded",
      missionId: trace.runId,
      occurredAt: trace.finishedAt,
      authority: "host",
      hostReceiptId: verificationReceipt.id,
      payload: { outcome },
    });
    recordedOutcomes += 1;
  }
}

process.stdout.write(`${JSON.stringify({
  output,
  imported: results.length,
  verified: results.filter((result) => result.classification === "verified").length,
  negative: results.filter((result) => result.classification === "negative").length,
  geneCandidates: results.filter((result) => result.geneCandidate !== null).length,
  admittedGenes: genes.list().length,
  recordedOutcomes,
  events: store.events().length,
}, null, 2)}\n`);
