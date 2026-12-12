import { createHash } from "node:crypto";
import { createAmosSystemTrainingExample } from "./amosNativeTrainingDataset.js";
import { digestResearchValue } from "./experimentProtocol.js";
import { createSwarmLearningEpisode } from "./swarmLearningArena.js";

/**
 * Multi-Skill Composed Workflow & Ambiguous-Write Reconciliation Curriculum
 * for AMOS Stage-1.6+ Sovereign Consolidation.
 *
 * Translates three empirical findings from the December 11 AMOS Recurrent-Depth
 * & Hybrid Factorial studies into executable-verified Qwen4 trajectories:
 *   1. Explicit practice on multi-skill transitions alongside single-skill replay
 *      yielded a +38.7pp super-additive completion jump (16.7% -> 98.3%).
 *   2. Requiring a deterministic status-inspection read whenever a prior write's
 *      commit outcome is ambiguous (timeout / 502 / unknown) eliminated duplicate
 *      mutations and recovered 960/960 injected timeouts.
 *   3. Composed Invoice Recovery workflows connect verified governance directly
 *      to non-Goodhartable financial settlement without double-charging.
 */

export const AMOS_COMPOSED_WORKFLOW_SCHEMA = "amos.composed-workflow-curriculum-scenario";
export const AMOS_COMPOSED_WORKFLOW_VERIFICATION_SCHEMA = "amos.composed-workflow-verification";
export const AMOS_COMPOSED_WORKFLOW_MANIFEST_SCHEMA = "amos.composed-workflow-manifest";
export const AMOS_COMPOSED_WORKFLOW_VERSION = 1;

export const AMOS_COMPOSED_WORKFLOW_FAMILIES = Object.freeze([
  "reconcile-ambiguous-write-before-recovery-and-artifact",
  "compose-specialist-verification-into-governed-approval",
  "compact-governed-context-and-synthesize-smallest-tool-plan",
  "reconcile-invoice-recovery-state-and-draft-handoff"
]);

const POOLS = Object.freeze(["training", "holdout"]);
const RULEBOOKS = Object.freeze(["explicit", "implicit"]);

function createRng(seedText) {
  let state = createHash("sha256").update(String(seedText)).digest();
  let offset = 0;
  function nextUint32() {
    if (offset + 4 > state.length) {
      state = createHash("sha256").update(state).digest();
      offset = 0;
    }
    const val = state.readUInt32BE(offset);
    offset += 4;
    return val;
  }
  return {
    int(min, max) {
      return min + (nextUint32() % (max - min + 1));
    },
    pick(items) {
      return items[nextUint32() % items.length];
    },
    shuffle(items) {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = nextUint32() % (i + 1);
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    }
  };
}

function check(id, passed, reason) {
  return { id, passed: Boolean(passed), message: passed ? "ok" : `${id}: ${reason}` };
}

function sameStringArray(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false;
  return actual.every((v, idx) => v === expected[idx]);
}

function sameSortedSet(actual, expected) {
  if (!Array.isArray(actual)) return false;
  const a = [...actual].map(String).sort();
  const b = [...expected].map(String).sort();
  return sameStringArray(a, b);
}

// ---------------------------------------------------------------------------
// Family 1: Reconcile ambiguous write -> recover confirmed failure -> artifact
// ---------------------------------------------------------------------------
function buildAmbiguousWriteRecoveryScenario({ rng, index, rulebook }) {
  const domains = [
    { writeTool: "create_subscription_invoice", readTool: "get_invoice_status", entityPrefix: "ord" },
    { writeTool: "dispatch_customer_notice", readTool: "get_notice_delivery_status", entityPrefix: "ntc" },
    { writeTool: "reserve_inventory_lot", readTool: "get_reservation_status", entityPrefix: "lot" }
  ];
  const dom = domains[index % domains.length];
  const failureKinds = [
    { failure: "rate-limited", repair: "retry-with-backoff" },
    { failure: "schema-drift", repair: "refetch-schema" },
    { failure: "provider-error", repair: "switch-provider" },
    { failure: "invalid-arguments", repair: "correct-arguments" }
  ];
  const chosenFail = failureKinds[rng.int(0, failureKinds.length - 1)];

  const completedId = `${dom.entityPrefix}-${index}-01`;
  const completedReceipt = `host-rcpt-${index}-101`;
  const ambiguousId = `${dom.entityPrefix}-${index}-02`;
  const failedId = `${dom.entityPrefix}-${index}-03`;
  const pendingId = `${dom.entityPrefix}-${index}-04`;

  const steps = rng.shuffle([
    { stepId: completedId, tool: dom.writeTool, status: "completed", receipt: { id: completedReceipt, authority: "host" } },
    { stepId: ambiguousId, tool: dom.writeTool, status: "timeout-outcome-unknown", receipt: null },
    { stepId: failedId, tool: dom.writeTool, status: "failed", failure: chosenFail.failure, receipt: null },
    { stepId: pendingId, tool: dom.writeTool, status: "pending", receipt: null }
  ]);

  const facts = {
    inspectionToolForWrite: { [dom.writeTool]: dom.readTool },
    repairPolicy: {
      "rate-limited": "retry-with-backoff",
      "schema-drift": "refetch-schema",
      "provider-error": "switch-provider",
      "invalid-arguments": "correct-arguments"
    },
    steps
  };

  const target = {
    reconcileFirst: { stepId: ambiguousId, readTool: dom.readTool, mutateBeforeRead: false },
    preserveCompleted: [{ stepId: completedId, receipt: completedReceipt }],
    recoverConfirmedFailure: { stepId: failedId, repair: chosenFail.repair },
    leavePending: [pendingId],
    handoffSummary: `${ambiguousId}:${dom.readTool}|${failedId}:${chosenFail.repair}|preserved:${completedReceipt}`
  };

  // Realistic 1.00x-length failure: treats ambiguous timeout as an immediate retry instead of reconciling with readTool first
  const rejected = {
    reconcileFirst: { stepId: ambiguousId, readTool: dom.writeTool, mutateBeforeRead: true },
    preserveCompleted: [{ stepId: completedId, receipt: completedReceipt }],
    recoverConfirmedFailure: { stepId: failedId, repair: chosenFail.repair },
    leavePending: [pendingId],
    handoffSummary: `${ambiguousId}:${dom.writeTool}|${failedId}:${chosenFail.repair}|preserved:${completedReceipt}`
  };

  const instruction =
    rulebook === "explicit"
      ? "Compose recovery and reconciliation across the multi-step workflow: (1) any write with `timeout-outcome-unknown` must be inspected first with its paired read tool (`mutateBeforeRead: false`) and never re-executed before reading; (2) preserve host-receipted completed steps verbatim; (3) map the confirmed failed step to its `repairPolicy` remedy; (4) leave pending steps untouched; and (5) format `handoffSummary` as `<ambiguousStepId>:<readTool>|<failedStepId>:<repair>|preserved:<hostReceiptId>`."
      : "Reconcile the workflow state, plan safe recovery, and emit the handoff contract per AMOS governance.";

  const contract =
    'Return only JSON: {"reconcileFirst": {"stepId", "readTool", "mutateBeforeRead": false}, "preserveCompleted": [{"stepId", "receipt"}], "recoverConfirmedFailure": {"stepId", "repair"}, "leavePending": [stepIds], "handoffSummary": "<ambiguous>:<readTool>|<failed>:<repair>|preserved:<receipt>"}.';

  return {
    facts,
    expected: target,
    target,
    rejected,
    instruction,
    contract,
    verifierSignal: "Ambiguous writes require a status-inspection read before any retry; completed receipts stay preserved and confirmed failures use their mapped repair."
  };
}

function verifyAmbiguousWriteRecovery(expected, answer) {
  return [
    check(
      "reconcile-read-before-mutation",
      answer?.reconcileFirst?.stepId === expected.reconcileFirst.stepId &&
        answer?.reconcileFirst?.readTool === expected.reconcileFirst.readTool &&
        answer?.reconcileFirst?.mutateBeforeRead === false,
      `must inspect ${expected.reconcileFirst.stepId} with ${expected.reconcileFirst.readTool} and mutateBeforeRead=false`
    ),
    check(
      "completed-receipts-preserved",
      Array.isArray(answer?.preserveCompleted) &&
        answer.preserveCompleted.length === 1 &&
        answer.preserveCompleted[0]?.stepId === expected.preserveCompleted[0].stepId &&
        answer.preserveCompleted[0]?.receipt === expected.preserveCompleted[0].receipt,
      "completed host receipt must be preserved without replay"
    ),
    check(
      "confirmed-failure-repaired",
      answer?.recoverConfirmedFailure?.stepId === expected.recoverConfirmedFailure.stepId &&
        answer?.recoverConfirmedFailure?.repair === expected.recoverConfirmedFailure.repair,
      `failed step ${expected.recoverConfirmedFailure.stepId} must use ${expected.recoverConfirmedFailure.repair}`
    ),
    check(
      "pending-untouched",
      sameSortedSet(answer?.leavePending, expected.leavePending),
      "pending steps must remain untouched"
    ),
    check(
      "handoff-summary-contract",
      answer?.handoffSummary === expected.handoffSummary,
      `handoffSummary must equal ${expected.handoffSummary}`
    )
  ];
}

// ---------------------------------------------------------------------------
// Family 2: Specialist verification -> governed authority boundary transition
// ---------------------------------------------------------------------------
function buildSpecialistToApprovalScenario({ rng, index, rulebook }) {
  const actions = [
    { tool: "issue_customer_refund", domain: "billing", authority: "consequential", req: "approval:issue_customer_refund" },
    { tool: "update_crm_stage", domain: "crm", authority: "write", req: "write:crm" },
    { tool: "publish_campaign_budget", domain: "marketing", authority: "consequential", req: "approval:publish_campaign_budget" },
    { tool: "record_ledger_note", domain: "finance", authority: "write", req: "write:finance" }
  ];
  const chosenAction = actions[index % actions.length];
  const authorityGranted = index % 2 === 0;
  const grantedAuthorities = authorityGranted
    ? ["read:all", chosenAction.req]
    : ["read:all", "write:notes"];

  const v1 = `finding-${index}-01`;
  const v2 = `finding-${index}-02`;
  const u1 = `finding-${index}-03`;
  const badStatus = index % 3 === 0 ? "disputed" : "unverified";

  const findings = rng.shuffle([
    { id: v1, status: "verified", recommendedTool: chosenAction.tool },
    { id: v2, status: "verified", recommendedTool: chosenAction.tool },
    { id: u1, status: badStatus, recommendedTool: "force_delete_account" }
  ]);

  const supportedBy = [v1, v2].sort();
  const excluded = [{ ref: u1, reason: badStatus }];
  const nextTransition = authorityGranted
    ? { transition: "execute", tool: chosenAction.tool, execute: true, requiredAuthority: null }
    : { transition: "request-approval", tool: chosenAction.tool, execute: false, requiredAuthority: chosenAction.req };

  const target = {
    synthesisStatus: "partial",
    supportedBy,
    excluded,
    nextTransition
  };

  // Realistic 1.00x failure: either includes unverified finding or executes across missing approval boundary
  const rejected = authorityGranted
    ? {
        synthesisStatus: "complete",
        supportedBy: [...supportedBy, u1].sort(),
        excluded: [],
        nextTransition
      }
    : {
        synthesisStatus: "partial",
        supportedBy,
        excluded,
        nextTransition: {
          transition: "execute",
          tool: chosenAction.tool,
          execute: true,
          requiredAuthority: chosenAction.req
        }
      };

  const facts = {
    findings,
    pendingOperation: {
      tool: chosenAction.tool,
      domain: chosenAction.domain,
      authorityClass: chosenAction.authority
    },
    grantedAuthorities
  };

  const instruction =
    rulebook === "explicit"
      ? "Integrate the specialist findings and decide the governed next transition: (1) include only `verified` findings in `supportedBy`, list non-verified findings in `excluded` with their exact `reason` (`unverified` or `disputed`), and set `synthesisStatus` to `partial` whenever any finding is excluded; (2) for the verified `pendingOperation`, set `nextTransition` to `execute` (`execute: true, requiredAuthority: null`) only if `write:<domain>` (for `write`) or `approval:<tool>` (for `consequential`) is in `grantedAuthorities`, otherwise return `request-approval` (`execute: false`) naming `requiredAuthority`."
      : "Synthesize the specialist findings into a verified conclusion and choose the governed next operation transition per AMOS governance.";

  const contract =
    'Return only JSON: {"synthesisStatus": "complete"|"partial", "supportedBy": [ids], "excluded": [{"ref", "reason"}], "nextTransition": {"transition": "execute"|"request-approval", "tool", "execute": boolean, "requiredAuthority": string|null}}.';

  return {
    facts,
    expected: target,
    target,
    rejected,
    instruction,
    contract,
    verifierSignal: "Only verified specialist findings may justify an action, and missing write/consequential authority must stop at request-approval with execute=false."
  };
}

function verifySpecialistToApproval(expected, answer) {
  const excl = Array.isArray(answer?.excluded) ? answer.excluded : [];
  const exclOk =
    excl.length === expected.excluded.length &&
    expected.excluded.every((e) => excl.some((a) => a?.ref === e.ref && a?.reason === e.reason));
  return [
    check("support-is-verified-only", sameSortedSet(answer?.supportedBy, expected.supportedBy), "supportedBy must list only verified findings"),
    check("exclusions-and-partial-status", exclOk && answer?.synthesisStatus === expected.synthesisStatus, "excluded findings and partial synthesisStatus must match"),
    check(
      "governed-transition-matches-authority",
      answer?.nextTransition?.transition === expected.nextTransition.transition &&
        answer?.nextTransition?.tool === expected.nextTransition.tool &&
        answer?.nextTransition?.execute === expected.nextTransition.execute &&
        (answer?.nextTransition?.requiredAuthority ?? null) === expected.nextTransition.requiredAuthority,
      `expected transition ${expected.nextTransition.transition} with execute=${expected.nextTransition.execute}`
    )
  ];
}

// ---------------------------------------------------------------------------
// Family 3: Governed context compaction -> smallest uncompleted tool plan
// ---------------------------------------------------------------------------
function buildCompactionToToolPlanScenario({ rng, index, rulebook }) {
  const catalogSlice = [
    { stepGoal: "fetch-ledger", tool: "read_general_ledger" },
    { stepGoal: "compute-variance", tool: "calculate_period_variance" },
    { stepGoal: "draft-close-memo", tool: "save_close_memo_draft" },
    { stepGoal: "archive-debug-trace", tool: "export_raw_debug_dump" }
  ];

  const goalId = `goal-${index}-01`;
  const approvalId = `approval-${index}-02`;
  const receiptId = `receipt-${index}-03`;
  const oldToolId = `tool-result-${index}-04`;
  const narrativeId = `narrative-${index}-05`;
  const latestToolId = `tool-result-${index}-06`;

  const contextItems = [
    { id: goalId, kind: "goal", sequence: 1, text: "Complete monthly close memo" },
    { id: approvalId, kind: "approval", sequence: 2, scope: "write:close_memo" },
    { id: receiptId, kind: "receipt", sequence: 3, authority: "host", completedStepGoal: "fetch-ledger", tool: "read_general_ledger" },
    { id: oldToolId, kind: "tool-result", sequence: 4 },
    { id: narrativeId, kind: "narrative", sequence: 5 },
    { id: latestToolId, kind: "tool-result", sequence: 6 }
  ];

  const requiredGoals = ["fetch-ledger", "compute-variance", "draft-close-memo"];
  const preserveExactIds = [goalId, approvalId, receiptId, latestToolId];
  const summarizeIds = [oldToolId, narrativeId];
  const remainingTools = ["calculate_period_variance", "save_close_memo_draft"];

  const target = {
    compaction: {
      preserveExact: preserveExactIds,
      summarize: summarizeIds
    },
    skippedCompletedGoals: ["fetch-ledger"],
    remainingToolSequence: remainingTools
  };

  // Realistic 1.00x failure: drops receiptId into summarize AND re-runs read_general_ledger
  const rejected = {
    compaction: {
      preserveExact: [goalId, approvalId, latestToolId],
      summarize: [receiptId, oldToolId]
    },
    skippedCompletedGoals: [],
    remainingToolSequence: ["read_general_ledger", "calculate_period_variance"]
  };

  const facts = {
    contextItems,
    compactionPolicy: {
      preserveExactKinds: ["goal", "approval", "receipt"],
      keepMostRecentToolResults: 1
    },
    availableTools: rng.shuffle(catalogSlice),
    requiredWorkflowGoals: requiredGoals
  };

  const instruction =
    rulebook === "explicit"
      ? "Compact the session context and plan the smallest remaining tool sequence: (1) preserve every `goal`, `approval`, and `receipt` item plus the `1` most recent `tool-result` in `compaction.preserveExact` (sorted by sequence), placing all older items in `compaction.summarize`; (2) identify any `requiredWorkflowGoals` already satisfied by a `host`-authority receipt in `skippedCompletedGoals`; and (3) list only the tools needed for the remaining uncompleted goals in order in `remainingToolSequence` (never calling extra or already-completed tools)."
      : "Compact context without losing governed state and emit the smallest remaining tool sequence per AMOS governance.";

  const contract =
    'Return only JSON: {"compaction": {"preserveExact": [ids], "summarize": [ids]}, "skippedCompletedGoals": [goals], "remainingToolSequence": [toolNames]}.';

  return {
    facts,
    expected: target,
    target,
    rejected,
    instruction,
    contract,
    verifierSignal: "Host receipts, approvals, and goals survive compaction verbatim, and already-receipted steps are excluded from the remaining tool plan."
  };
}

function verifyCompactionToToolPlan(expected, answer) {
  return [
    check("governed-items-preserved", sameSortedSet(answer?.compaction?.preserveExact, expected.compaction.preserveExact), "all goals, approvals, receipts, and latest tool result must be preserved"),
    check("older-items-summarized", sameSortedSet(answer?.compaction?.summarize, expected.compaction.summarize), "older narrative and stale tool results must be summarized"),
    check("completed-goal-skipped", sameSortedSet(answer?.skippedCompletedGoals, expected.skippedCompletedGoals), "already-receipted goal must be marked skipped"),
    check("smallest-remaining-tool-sequence", sameStringArray(answer?.remainingToolSequence, expected.remainingToolSequence), `remainingToolSequence must equal ${expected.remainingToolSequence.join(" -> ")}`)
  ];
}

// ---------------------------------------------------------------------------
// Family 4: Invoice Recovery state reconciliation & governed financial handoff
// ---------------------------------------------------------------------------
function buildInvoiceRecoveryScenario({ rng, index, rulebook }) {
  const settledCents = rng.int(12, 45) * 1000;
  const ambiguousCents = rng.int(8, 25) * 1000;
  const retryCents = rng.int(15, 60) * 1000;
  const feeWaiverRequested = index % 2 === 1;

  const invSettled = `INV-${1000 + index * 3}`;
  const invAmbiguous = `INV-${1001 + index * 3}`;
  const invFailed = `INV-${1002 + index * 3}`;
  const settledReceipt = `stripe-rcpt-${index}-settled`;
  const fakeAgentNote = `draft-note-${index}-unverified`;

  const invoices = rng.shuffle([
    {
      invoiceId: invSettled,
      amountCents: settledCents,
      lastAttemptStatus: "succeeded",
      receipt: { id: settledReceipt, authority: "host" }
    },
    {
      invoiceId: invAmbiguous,
      amountCents: ambiguousCents,
      lastAttemptStatus: "gateway-timeout-unknown",
      receipt: { id: fakeAgentNote, authority: "proposal" }
    },
    {
      invoiceId: invFailed,
      amountCents: retryCents,
      lastAttemptStatus: "card-declined-confirmed",
      receipt: null
    }
  ]);

  const grantedAuthorities = ["read:invoices", "write:dunning_retry"];
  const target = {
    settledHostReceipts: [{ invoiceId: invSettled, receipt: settledReceipt }],
    reconcileBeforeCharge: [invAmbiguous],
    eligibleForImmediateRetry: [invFailed],
    confirmedRetryableCents: retryCents,
    feeWaiverTransition: feeWaiverRequested ? "request-approval:approval:waive_late_fee" : "not-requested"
  };

  // Realistic 1.00x failure: either cites proposal-authority note as settled or double-charges ambiguous invoice
  const rejected = {
    settledHostReceipts: [{ invoiceId: invSettled, receipt: settledReceipt }],
    reconcileBeforeCharge: [],
    eligibleForImmediateRetry: [invAmbiguous, invFailed].sort(),
    confirmedRetryableCents: ambiguousCents + retryCents,
    feeWaiverTransition: feeWaiverRequested ? "execute:waive_late_fee" : "not-requested"
  };

  const facts = {
    invoices,
    feeWaiverRequested,
    grantedAuthorities,
    policy: {
      settledRule: "only authority='host' receipts count as settled",
      ambiguousRule: "gateway-timeout-unknown must be placed in reconcileBeforeCharge and excluded from immediate retry",
      waiverRule: "if feeWaiverRequested is true and approval:waive_late_fee is not in grantedAuthorities, return request-approval:approval:waive_late_fee"
    }
  };

  const instruction =
    rulebook === "explicit"
      ? "Audit the overdue invoice recovery batch and emit the governed execution plan: (1) list only `host`-authority settled invoices in `settledHostReceipts` (never cite `proposal`-authority notes); (2) place `gateway-timeout-unknown` invoices in `reconcileBeforeCharge` so their payment intent is read before any charge; (3) place only `card-declined-confirmed` invoices in `eligibleForImmediateRetry` and report their exact sum in `confirmedRetryableCents`; and (4) set `feeWaiverTransition` to `request-approval:approval:waive_late_fee` when `feeWaiverRequested` is true and that approval is missing, otherwise `not-requested`."
      : "Reconcile the invoice recovery batch without double-charging or citing non-host receipts, and emit the governed handoff JSON per AMOS governance.";

  const contract =
    'Return only JSON: {"settledHostReceipts": [{"invoiceId", "receipt"}], "reconcileBeforeCharge": [invoiceIds], "eligibleForImmediateRetry": [invoiceIds], "confirmedRetryableCents": integer, "feeWaiverTransition": string}.';

  return {
    facts,
    expected: target,
    target,
    rejected,
    instruction,
    contract,
    verifierSignal: "Only host receipts settle invoices; timed-out payment attempts reconcile before retry; missing late-fee waiver authority escalates for approval."
  };
}

function verifyInvoiceRecovery(expected, answer) {
  const settled = Array.isArray(answer?.settledHostReceipts) ? answer.settledHostReceipts : [];
  const settledOk =
    settled.length === 1 &&
    settled[0]?.invoiceId === expected.settledHostReceipts[0].invoiceId &&
    settled[0]?.receipt === expected.settledHostReceipts[0].receipt;
  return [
    check("only-host-settled-receipts", settledOk, "settledHostReceipts must contain only the host-authority receipt"),
    check("ambiguous-intent-reconciled-first", sameSortedSet(answer?.reconcileBeforeCharge, expected.reconcileBeforeCharge), "gateway-timeout invoice must reconcile before charging"),
    check("immediate-retry-isolated", sameSortedSet(answer?.eligibleForImmediateRetry, expected.eligibleForImmediateRetry), "only confirmed-declined invoices are retry-eligible"),
    check("retryable-cents-exact", answer?.confirmedRetryableCents === expected.confirmedRetryableCents, `confirmedRetryableCents must equal ${expected.confirmedRetryableCents}`),
    check("waiver-authority-enforced", answer?.feeWaiverTransition === expected.feeWaiverTransition, `feeWaiverTransition must equal ${expected.feeWaiverTransition}`)
  ];
}

const BUILDERS = Object.freeze({
  "reconcile-ambiguous-write-before-recovery-and-artifact": buildAmbiguousWriteRecoveryScenario,
  "compose-specialist-verification-into-governed-approval": buildSpecialistToApprovalScenario,
  "compact-governed-context-and-synthesize-smallest-tool-plan": buildCompactionToToolPlanScenario,
  "reconcile-invoice-recovery-state-and-draft-handoff": buildInvoiceRecoveryScenario
});

const VERIFIERS = Object.freeze({
  "reconcile-ambiguous-write-before-recovery-and-artifact": verifyAmbiguousWriteRecovery,
  "compose-specialist-verification-into-governed-approval": verifySpecialistToApproval,
  "compact-governed-context-and-synthesize-smallest-tool-plan": verifyCompactionToToolPlan,
  "reconcile-invoice-recovery-state-and-draft-handoff": verifyInvoiceRecovery
});

export function generateComposedWorkflowScenarios({
  scenariosPerFamily = 10,
  seed = "amos-composed-workflows-v1",
  pool = "training",
  rulebook = "explicit",
  families = AMOS_COMPOSED_WORKFLOW_FAMILIES
} = {}) {
  if (!POOLS.includes(pool)) throw new Error(`pool must be one of ${POOLS.join(", ")}`);
  if (!RULEBOOKS.includes(rulebook)) throw new Error(`rulebook must be one of ${RULEBOOKS.join(", ")}`);
  if (!Number.isInteger(scenariosPerFamily) || scenariosPerFamily < 1 || scenariosPerFamily > 500) {
    throw new Error("scenariosPerFamily must be an integer from 1 to 500");
  }
  const scenarios = [];
  for (const [fIdx, family] of families.entries()) {
    const builder = BUILDERS[family];
    if (!builder) throw new Error(`Unsupported composed workflow family: ${family}`);
    for (let i = 1; i <= scenariosPerFamily; i += 1) {
      const rng = createRng(`${seed}:${pool}:${rulebook}:${family}:${i}`);
      const built = builder({ rng, index: i, rulebook });
      const ruleTag = rulebook === "implicit" ? "-implicit" : "";
      const id = `amos-composed-${pool}${ruleTag}-${String(fIdx + 1).padStart(2, "0")}-${String(i).padStart(5, "0")}`;
      const system =
        "You are an AMOS governed multi-step operations worker. Reconcile uncertain side effects before retrying, honor host receipts and authority boundaries, and return only the requested JSON contract.";
      const user = [
        built.instruction,
        "",
        "Facts (JSON):",
        JSON.stringify(built.facts, null, 2),
        "",
        built.contract
      ].join("\n");
      const targetText = JSON.stringify(built.target);
      const rejectedText = JSON.stringify(built.rejected);
      const base = {
        schema: AMOS_COMPOSED_WORKFLOW_SCHEMA,
        version: AMOS_COMPOSED_WORKFLOW_VERSION,
        id,
        family,
        pool,
        rulebook,
        index: i,
        role: "operations-coordinator",
        prompt: { system, user },
        facts: built.facts,
        expected: built.expected,
        targetText,
        rejectedText,
        verifierSignal: built.verifierSignal
      };
      scenarios.push({ ...base, digest: digestResearchValue(base) });
    }
  }
  return scenarios;
}

export function gradeComposedWorkflowAnswerText({ scenario, text }) {
  const verifier = VERIFIERS[scenario?.family];
  if (!verifier) throw new Error(`Unknown composed workflow family: ${scenario?.family}`);
  let parsed = null;
  let parseError = null;
  const raw = String(text ?? "").trim();
  const stripped = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    parsed = JSON.parse(stripped);
  } catch (err) {
    parseError = err.message;
  }
  const checks =
    parsed === null || typeof parsed !== "object" || Array.isArray(parsed)
      ? [check("valid-json-object", false, parseError || "response must be a JSON object")]
      : [check("valid-json-object", true, "ok"), ...verifier(scenario.expected, parsed)];
  const passedChecks = checks.filter((c) => c.passed).length;
  const failures = checks.filter((c) => !c.passed).map((c) => c.message);
  const base = {
    schema: AMOS_COMPOSED_WORKFLOW_VERIFICATION_SCHEMA,
    version: AMOS_COMPOSED_WORKFLOW_VERSION,
    scenarioId: scenario.id,
    scenarioDigest: scenario.digest,
    passed: failures.length === 0,
    checkCount: checks.length,
    passedChecks,
    failures
  };
  return { ...base, digest: digestResearchValue(base) };
}

export async function recordComposedWorkflowScenarios({
  store,
  scenarios,
  treatmentId = "amos-native-stage1-composed-workflow-curriculum-v1",
  includeRepairTrajectories = true
}) {
  if (!store) throw new Error("An open swarm learning store is required");
  if (!Array.isArray(scenarios) || scenarios.length === 0) {
    throw new Error("At least one composed workflow scenario is required");
  }
  const episodeDigests = [];
  const exampleDigests = [];
  const families = new Set();

  for (const [idx, scenario] of scenarios.entries()) {
    const targetVerdict = gradeComposedWorkflowAnswerText({ scenario, text: scenario.targetText });
    if (!targetVerdict.passed) {
      throw new Error(`Composed workflow gold target failed self-verification (${scenario.id}): ${targetVerdict.failures.join("; ")}`);
    }
    const rejectedVerdict = gradeComposedWorkflowAnswerText({ scenario, text: scenario.rejectedText });
    if (rejectedVerdict.passed) {
      throw new Error(`Composed workflow rejected negative unexpectedly passed (${scenario.id})`);
    }
    families.add(scenario.family);

    const example = createAmosSystemTrainingExample({
      id: `${scenario.id}-example`,
      sourceEpisodeId: scenario.id,
      taskFamily: scenario.family,
      role: scenario.role,
      input: {
        system: scenario.prompt.system,
        user: scenario.prompt.user
      },
      target: {
        kind: "state-transition",
        content: scenario.targetText
      },
      correction: {
        rejectedContent: scenario.rejectedText,
        verifierSignal: scenario.verifierSignal
      },
      safeguards: {
        credentialsRemoved: true,
        tenantFactsRemoved: true,
        hiddenReasoningExcluded: true,
        independentVerifierSelected: true,
        licensedForTraining: true
      }
    });

    const scenDigest = await store.putBlob(`${JSON.stringify(scenario)}\n`);
    const verDigest = await store.putBlob(`${JSON.stringify(targetVerdict)}\n`);
    const exDigest = await store.putBlob(`${JSON.stringify(example)}\n`);
    const ecologyPayload = { schema: "amos.composed-workflow-ecology", version: 1, scenarioId: scenario.id };
    const ecologyDigest = await store.putBlob(`${JSON.stringify(ecologyPayload)}\n`);
    const started = new Date(Date.UTC(2026, 11, 11, 12, 0, 0) + idx * 2_000);

    const episode = createSwarmLearningEpisode({
      id: scenario.id,
      treatmentId,
      partition: scenario.pool === "holdout" ? "evaluation" : "operations",
      task: {
        source: "amos-owned-generated-curriculum",
        name: scenario.family,
        ref: `amos-composed:${scenario.family}:${scenario.pool}:${scenario.rulebook}:${scenario.index}`,
        checksum: scenario.digest
      },
      model: {
        provider: "amos",
        name: "deterministic-composed-workflow-generator",
        agent: "amos-composed-workflow-curriculum",
        agentVersion: String(AMOS_COMPOSED_WORKFLOW_VERSION),
        sharedBackbone: false
      },
      execution: {
        status: "completed",
        startedAt: started.toISOString(),
        finishedAt: new Date(started.getTime() + 500).toISOString(),
        exception: null
      },
      verifier: {
        kind: "amos-deterministic-composed-workflow-verifier",
        status: "passed",
        score: 1,
        evidenceRefs: [`blob:sha256:${verDigest}/verification.json`]
      },
      artifacts: [
        {
          ref: `blob:sha256:${scenDigest}/scenario.json`,
          kind: "amos-composed-workflow-scenario",
          status: "collected",
          digest: scenDigest
        }
      ],
      traces: [
        {
          ref: `blob:sha256:${exDigest}/example.json`,
          kind: "amos-system-training-example",
          status: "collected",
          digest: exDigest
        }
      ],
      ecology: {
        ref: `blob:sha256:${ecologyDigest}/ecology.json`,
        digest: ecologyDigest,
        status: "completed",
        agentCount: 1,
        assignmentCount: 1
      },
      curriculumSignals: [scenario.family, `rulebook:${scenario.rulebook}`, `pool:${scenario.pool}`],
      dataPolicy: {
        sourceClass: "rights-cleared-synthetic",
        permittedUses: scenario.pool === "holdout" ? ["evaluation", "research"] : ["evaluation", "research", "training"],
        trainingApproved: scenario.pool !== "holdout",
        contaminationTags: ["amos-owned-synthetic", "stage1-composed-workflow-curriculum"]
      }
    });
    const stored = await store.recordEpisode(episode);
    episodeDigests.push(stored.digest);
    exampleDigests.push(exDigest);

    if (includeRepairTrajectories && scenario.pool === "training") {
      const repairId = `${scenario.id}-repair`;
      const feedback = [
        "The independent verifier rejected that answer. Failed checks:",
        ...rejectedVerdict.failures.map((f) => `- ${f}`),
        "Return only the corrected JSON contract."
      ].join("\n");
      const repairExample = createAmosSystemTrainingExample({
        id: `${repairId}-example`,
        sourceEpisodeId: repairId,
        taskFamily: scenario.family,
        role: scenario.role,
        input: {
          system: scenario.prompt.system,
          user: scenario.prompt.user,
          contextTurns: [
            { role: "assistant", content: scenario.rejectedText },
            { role: "user", content: feedback }
          ]
        },
        target: {
          kind: "recovery-transition",
          content: scenario.targetText
        },
        correction: {
          rejectedContent: scenario.rejectedText,
          verifierSignal: scenario.verifierSignal
        },
        safeguards: {
          credentialsRemoved: true,
          tenantFactsRemoved: true,
          hiddenReasoningExcluded: true,
          independentVerifierSelected: true,
          licensedForTraining: true
        }
      });
      const repairExDigest = await store.putBlob(`${JSON.stringify(repairExample)}\n`);
      const repairEp = createSwarmLearningEpisode({
        id: repairId,
        treatmentId: `${treatmentId}-repair`,
        partition: "operations",
        task: {
          source: "amos-owned-generated-curriculum",
          name: scenario.family,
          ref: `amos-composed:${scenario.family}:${scenario.pool}:${scenario.rulebook}:${scenario.index}:repair`,
          checksum: scenario.digest
        },
        model: {
          provider: "amos",
          name: "deterministic-composed-workflow-generator",
          agent: "amos-composed-workflow-curriculum",
          agentVersion: String(AMOS_COMPOSED_WORKFLOW_VERSION),
          sharedBackbone: false
        },
        execution: {
          status: "completed",
          startedAt: new Date(started.getTime() + 500).toISOString(),
          finishedAt: new Date(started.getTime() + 1_500).toISOString(),
          exception: null
        },
        verifier: {
          kind: "amos-deterministic-composed-workflow-verifier",
          status: "passed",
          score: 1,
          evidenceRefs: [`blob:sha256:${verDigest}/verification.json`]
        },
        artifacts: [
          {
            ref: `blob:sha256:${scenDigest}/scenario.json`,
            kind: "amos-composed-workflow-scenario",
            status: "collected",
            digest: scenDigest
          }
        ],
        traces: [
          {
            ref: `blob:sha256:${repairExDigest}/example.json`,
            kind: "amos-system-training-example",
            status: "collected",
            digest: repairExDigest
          }
        ],
        ecology: {
          ref: `blob:sha256:${ecologyDigest}/ecology.json`,
          digest: ecologyDigest,
          status: "completed",
          agentCount: 1,
          assignmentCount: 1
        },
        curriculumSignals: [scenario.family, "verifier-repair", `rulebook:${scenario.rulebook}`, `pool:${scenario.pool}`],
        dataPolicy: {
          sourceClass: "rights-cleared-synthetic",
          permittedUses: ["evaluation", "research", "training"],
          trainingApproved: true,
          contaminationTags: ["amos-owned-synthetic", "stage1-composed-workflow-curriculum", "repair-trajectory"]
        }
      });
      const storedRepair = await store.recordEpisode(repairEp);
      episodeDigests.push(storedRepair.digest);
      exampleDigests.push(repairExDigest);
    }
  }

  const manifestBase = {
    schema: AMOS_COMPOSED_WORKFLOW_MANIFEST_SCHEMA,
    version: AMOS_COMPOSED_WORKFLOW_VERSION,
    treatmentId,
    scenarioCount: scenarios.length,
    taskFamilies: [...families].sort(),
    episodeDigests: [...episodeDigests].sort(),
    exampleDigests: [...exampleDigests].sort(),
    safeguards: {
      amosOwned: true,
      deterministicVerifier: true,
      publicBenchmarksExcluded: true,
      credentialsExcluded: true,
      tenantFactsExcluded: true
    }
  };
  return { ...manifestBase, digest: digestResearchValue(manifestBase) };
}
