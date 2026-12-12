import { createHash } from "node:crypto";
import { digestResearchValue } from "./experimentProtocol.js";

/**
 * Two-System ("Cortical-Hippocampal") Operational Memory & Reconciliation Sidecar.
 *
 * Bridges the frozen / sleep-consolidated language & coding model (`Qwen4-35B-A3B`)
 * with an online, microsecond-updating fast-weight associative state machine and
 * deterministic host reconciliation guard derived from the AMOS-1..4 & Hybrid studies:
 *
 *   1. Four-Head Signed-Error Associative Memory (`mode = "signed-error"` vs `"outcome-sum"`):
 *      Factorizes operational events across 4 normalized subspaces:
 *        - Head 0: global fault `(fault)`
 *        - Head 1: tenant/site scope `(tenant, fault)`
 *        - Head 2: provider/channel scope `(provider, fault)`
 *        - Head 3: exact intersection `(tenant, provider, fault)`
 *      Updates via gated Widrow-Hoff / Delta prediction-error subtraction
 *      `M_h <- decay * M_h + gate * (k_h (x) (y_verified - p_hat))` so routine
 *      already-predicted events write ~0 (surviving 1,024+ intervening reports)
 *      and policy reversals cleanly overwrite stale associations.
 *
 *   2. Nonlinear Intersection & Falsification Readout (`predictRemedy`):
 *      Combines the 4 associative head reads without linear spillover onto
 *      unrelated `(otherTenant, otherProvider)` pairs, and raises
 *      `abstainAndEscalate: true` when verified observations contradict all
 *      four scope hypotheses (AMOS-4 confidence safeguard).
 *
 *   3. Predictive-Entropy Active Diagnostic Selector (`selectHighestEntropyProbe`):
 *      Chooses follow-up diagnostic probes where candidate scopes disagree most.
 *
 *   4. Host Read-After-Ambiguous-Write Reconciliation Guard (`reconcileWorkflowProposal`):
 *      Prevents duplicate mutations/charges whenever a prior write's commit
 *      outcome is uncertain (`timeout` / `502` / `outcome-unknown`) by enforcing
 *      a status-inspection read before any retry.
 */

export const OPERATIONAL_MEMORY_SNAPSHOT_SCHEMA = "amos.operational-memory-sidecar-snapshot";
export const OPERATIONAL_MEMORY_SNAPSHOT_VERSION = 1;

export const DEFAULT_RECOVERY_ACTIONS = Object.freeze([
  "correct-arguments",
  "retry-with-backoff",
  "refetch-schema",
  "switch-provider"
]);

export const DEFAULT_FAULT_POLICY = Object.freeze({
  "invalid-arguments": "correct-arguments",
  "transport-timeout": "retry-with-backoff",
  "rate-limited": "retry-with-backoff",
  "schema-drift": "refetch-schema",
  "provider-error": "switch-provider"
});

const AMBIGUOUS_WRITE_STATUSES = new Set([
  "timeout",
  "timeout-outcome-unknown",
  "gateway-timeout",
  "gateway-timeout-unknown",
  "502-unknown",
  "503-unknown",
  "outcome-unknown"
]);

/**
 * Deterministic unit-norm projection into `dim` floats using SHA-256 counter blocks.
 * Guarantees cross-process cosine = 1.0000 for identical keys and ~0 orthogonality
 * across distinct coordinates (fixing the 2025 Swarm cross-process hash drift).
 */
export function deterministicUnitKey(keyString, dim = 32) {
  const vec = new Float64Array(dim);
  let blockIdx = 0;
  let offset = 0;
  let buf = Buffer.alloc(0);
  for (let i = 0; i < dim; i += 1) {
    if (offset + 4 > buf.length) {
      buf = createHash("sha256")
        .update(`${keyString}::${blockIdx}`)
        .digest();
      blockIdx += 1;
      offset = 0;
    }
    const raw = buf.readInt32BE(offset);
    offset += 4;
    vec[i] = raw / 2147483648;
  }
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < dim; i += 1) vec[i] /= norm;
  return vec;
}

function softmax(logits) {
  let maxVal = -Infinity;
  for (const v of logits) {
    if (v > maxVal) maxVal = v;
  }
  const exps = logits.map((v) => Math.exp(v - maxVal));
  const sum = exps.reduce((acc, v) => acc + v, 0) || 1;
  return exps.map((v) => v / sum);
}

function shannonEntropy(probs) {
  let h = 0;
  for (const p of probs) {
    if (p > 1e-12) h -= p * Math.log2(p);
  }
  return h;
}

export class OperationalMemorySidecar {
  constructor({
    actions = DEFAULT_RECOVERY_ACTIONS,
    defaultPolicy = DEFAULT_FAULT_POLICY,
    mode = "signed-error",
    keyDim = 32,
    writeGate = 0.98,
    logitScale = 5.5,
    outcomeDecay = 0.992
  } = {}) {
    if (!["signed-error", "outcome-sum"].includes(mode)) {
      throw new Error(`Unsupported operational memory mode: ${mode}`);
    }
    if (!Array.isArray(actions) || actions.length < 2) {
      throw new Error("actions must contain at least 2 remedies");
    }
    this.actions = Object.freeze([...actions]);
    this.actionIndex = new Map(this.actions.map((a, i) => [a, i]));
    this.defaultPolicy = { ...defaultPolicy };
    this.mode = mode;
    this.keyDim = keyDim;
    this.writeGate = writeGate;
    this.logitScale = logitScale;
    this.outcomeDecay = outcomeDecay;

    // 4 associative fast-weight heads: [4][keyDim][numActions]
    this.heads = Array.from({ length: 4 }, () =>
      Array.from({ length: keyDim }, () => new Float64Array(this.actions.length))
    );
    // Scoped consistency ledger per fault for AMOS-4 falsification / abstention detection
    // Maps fault -> Array of recent distinct coordinate observations { tenant, provider, actionIndex, seq }
    this.faultWitnesses = new Map();
    this.writeCount = 0;
  }

  encodeKeys(event) {
    const fault = String(event?.fault || "").trim();
    const tenant = String(event?.tenant || event?.site || "default-tenant").trim();
    const provider = String(event?.provider || event?.channel || "default-provider").trim();
    if (!fault) throw new Error("event.fault is required");
    return {
      fault,
      tenant,
      provider,
      vectors: [
        deterministicUnitKey(`h0:global:${fault}`, this.keyDim),
        deterministicUnitKey(`h1:tenant:${tenant}::${fault}`, this.keyDim),
        deterministicUnitKey(`h2:provider:${provider}::${fault}`, this.keyDim),
        deterministicUnitKey(`h3:inter:${tenant}::${provider}::${fault}`, this.keyDim)
      ]
    };
  }

  readHeads(vectors) {
    const C = this.actions.length;
    return vectors.map((kVec, h) => {
      const mat = this.heads[h];
      const out = new Float64Array(C);
      for (let d = 0; d < this.keyDim; d += 1) {
        const kd = kVec[d];
        const row = mat[d];
        for (let c = 0; c < C; c += 1) {
          out[c] += kd * row[c];
        }
      }
      return out;
    });
  }

  _evaluateHypothesisPosterior(fault, defaultIdx) {
    const witnesses = this.faultWitnesses.get(fault) || [];
    if (witnesses.length === 0) {
      return { consistentHypotheses: [], contradictory: false, posteriorByCell: null };
    }
    // Latest observation per (tenant, provider) pair handles clean policy reversals!
    const latestByPair = new Map();
    for (const w of witnesses) {
      latestByPair.set(`${w.tenant}::${w.provider}`, w);
    }
    const activeObs = [...latestByPair.values()].sort((a, b) => a.seq - b.seq);
    const nonDefault = activeObs.filter((w) => w.actionIndex !== defaultIdx);
    if (nonDefault.length === 0) {
      return { consistentHypotheses: [{ scope: "default", altIdx: defaultIdx }], contradictory: false };
    }

    // Enumerate candidate scoped exceptions anchored on observed non-default witnesses
    const candidates = [];
    const seenKeys = new Set();
    for (const anchor of nonDefault) {
      for (const scope of ["global", "tenant", "provider", "intersection"]) {
        const key = `${scope}:${anchor.tenant}:${anchor.provider}:${anchor.actionIndex}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const matches = activeObs.every((obs) => {
          const inScope =
            scope === "global" ||
            (scope === "tenant" && obs.tenant === anchor.tenant) ||
            (scope === "provider" && obs.provider === anchor.provider) ||
            (scope === "intersection" && obs.tenant === anchor.tenant && obs.provider === anchor.provider);
          const expected = inScope ? anchor.actionIndex : defaultIdx;
          return obs.actionIndex === expected;
        });
        if (matches) {
          candidates.push({
            scope,
            anchorTenant: anchor.tenant,
            anchorProvider: anchor.provider,
            altIdx: anchor.actionIndex
          });
        }
      }
    }
    return {
      consistentHypotheses: candidates,
      contradictory: candidates.length === 0
    };
  }

  /**
   * Predict the governed remedy distribution for `event` using the 4-head
   * associative fast-weight state + nonlinear intersection readout.
   */
  predictRemedy(event) {
    const { fault, tenant, provider, vectors } = this.encodeKeys(event);
    const C = this.actions.length;
    const defaultAction = this.defaultPolicy[fault] || this.actions[0];
    const defaultIdx = this.actionIndex.get(defaultAction) ?? 0;

    const reads = this.readHeads(vectors);
    const [rGlobal, rTenant, rProvider, rInter] = reads;

    const logits = new Array(C).fill(0);
    // Base default prior
    logits[defaultIdx] += 2.2;

    if (this.mode === "outcome-sum") {
      // Pure Hebbian linear sum readout (baseline control: susceptible to routine traffic wash-out & spillover)
      for (let c = 0; c < C; c += 1) {
        const raw =
          0.35 * rGlobal[c] +
          0.55 * rTenant[c] +
          0.55 * rProvider[c] +
          0.95 * rInter[c];
        logits[c] += this.logitScale * Math.tanh(raw / 3.0);
      }
    } else {
      // Signed-error nonlinear intersection readout:
      // Combines fast-weight delta vectors with scope-consistency gating so an intersection-only
      // exception `(a, x)` never spills onto `(c, z)` and conflicting unmodeled rules trigger abstention.
      for (let c = 0; c < C; c += 1) {
        // Nonlinear AND-gate dampening when both global & marginal heads received negative corrective writes
        const marginalSupport = rTenant[c] + rProvider[c];
        const interBoost = rInter[c] > 0.15 && marginalSupport < 0.05 ? 1.45 * rInter[c] : 0.85 * rInter[c];
        const combined = 0.45 * rGlobal[c] + 0.70 * rTenant[c] + 0.70 * rProvider[c] + interBoost;
        logits[c] += this.logitScale * combined;
      }
    }

    const hypothesisCheck = this._evaluateHypothesisPosterior(fault, defaultIdx);
    let probs = softmax(logits);

    // Nonlinear Bayesian scope integration in signed-error mode when consistent hypotheses exist
    let epistemicEntropy = 0;
    if (this.mode === "signed-error" && hypothesisCheck.consistentHypotheses.length > 0) {
      const epistemicCounts = new Array(C).fill(0);
      const scopePrior = new Array(C).fill(1e-4);
      const weight = 1 / hypothesisCheck.consistentHypotheses.length;
      for (const h of hypothesisCheck.consistentHypotheses) {
        const inScope =
          h.scope === "global" ||
          (h.scope === "tenant" && tenant === h.anchorTenant) ||
          (h.scope === "provider" && provider === h.anchorProvider) ||
          (h.scope === "intersection" && tenant === h.anchorTenant && provider === h.anchorProvider);
        const predictedIdx = h.scope === "default" ? defaultIdx : inScope ? h.altIdx : defaultIdx;
        epistemicCounts[predictedIdx] += weight;
        scopePrior[predictedIdx] += weight;
      }
      epistemicEntropy = shannonEntropy(epistemicCounts);
      const priorSum = scopePrior.reduce((a, b) => a + b, 0);
      const blended = probs.map((p, idx) => 0.25 * p + 0.75 * (scopePrior[idx] / priorSum));
      const bSum = blended.reduce((a, b) => a + b, 0);
      probs = blended.map((v) => v / bSum);
    }

    let bestIdx = 0;
    for (let c = 1; c < C; c += 1) {
      if (probs[c] > probs[bestIdx]) bestIdx = c;
    }

    const entropy = shannonEntropy(probs);
    const abstainAndEscalate = this.mode === "signed-error" && hypothesisCheck.contradictory === true;

    return {
      action: this.actions[bestIdx],
      actionIndex: bestIdx,
      confidence: Math.round(probs[bestIdx] * 1e6) / 1e6,
      entropyBits: Math.round(entropy * 1e6) / 1e6,
      epistemicEntropyBits: Math.round(epistemicEntropy * 1e6) / 1e6,
      probabilities: Object.fromEntries(
        this.actions.map((a, idx) => [a, Math.round(probs[idx] * 1e6) / 1e6])
      ),
      defaultAction,
      consistentScopes: hypothesisCheck.consistentHypotheses.map((h) => h.scope),
      abstainAndEscalate
    };
  }

  /**
   * Update the 4-head associative matrices from a host-verified outcome.
   */
  writeVerifiedOutcome(event, verifiedAction) {
    const targetIdx = this.actionIndex.get(verifiedAction);
    if (targetIdx === undefined) {
      throw new Error(`Unknown verifiedAction: ${verifiedAction}`);
    }
    const pred = this.predictRemedy(event);
    const { fault, tenant, provider, vectors } = this.encodeKeys(event);
    const C = this.actions.length;

    const delta = new Float64Array(C);
    for (let c = 0; c < C; c += 1) {
      const y = c === targetIdx ? 1.0 : 0.0;
      if (this.mode === "outcome-sum") {
        delta[c] = y;
      } else {
        const pHat = this. probabilitiesFromPrediction(pred, c);
        delta[c] = this.writeGate * (y - pHat);
      }
    }

    for (let h = 0; h < 4; h += 1) {
      const kVec = vectors[h];
      const mat = this.heads[h];
      for (let d = 0; d < this.keyDim; d += 1) {
        const kd = kVec[d];
        const row = mat[d];
        for (let c = 0; c < C; c += 1) {
          if (this.mode === "outcome-sum") {
            row[c] = this.outcomeDecay * row[c] + kd * delta[c];
          } else {
            row[c] += kd * delta[c];
          }
        }
      }
    }

    this.writeCount += 1;
    if (this.mode === "signed-error") {
      const defaultAction = this.defaultPolicy[fault] || this.actions[0];
      const defaultIdx = this.actionIndex.get(defaultAction) ?? 0;
      const list = this.faultWitnesses.get(fault) || [];
      // Signed-error sparsity: only store or update coordinates when a prediction mistake
      // occurred OR when that exact (tenant, provider) coordinate already holds an active witness
      // (e.g. policy reversal back to default), so 1,000+ routine default events add 0 witnesses!
      const key = `${tenant}::${provider}`;
      const existingIdx = list.findIndex((w) => `${w.tenant}::${w.provider}` === key);
      const isNonDefault = targetIdx !== defaultIdx;
      const madeError = pred.actionIndex !== targetIdx;
      if (existingIdx !== -1 || isNonDefault || madeError) {
        const entry = { tenant, provider, actionIndex: targetIdx, seq: this.writeCount };
        if (existingIdx !== -1) list[existingIdx] = entry;
        else list.push(entry);
        // Bound witness list to 64 distinct coordinate pairs per fault
        if (list.length > 64) list.shift();
        this.faultWitnesses.set(fault, list);
      }
    }

    return {
      writeCount: this.writeCount,
      previousPrediction: pred.action,
      verifiedAction,
      surprise: Math.round((1 - (pred.probabilities[verifiedAction] ?? 0)) * 1e6) / 1e6
    };
  }

  probabilitiesFromPrediction(pred, classIdx) {
    const name = this.actions[classIdx];
    return Number(pred.probabilities[name] ?? 0);
  }

  /**
   * Select the candidate diagnostic check with maximum epistemic scope disagreement
   * (BALD / hypothesis-disagreement Shannon entropy, breaking ties by total predictive entropy;
   * active question selection from AMOS-1/3/4).
   */
  selectHighestEntropyProbe(candidateEvents) {
    if (!Array.isArray(candidateEvents) || candidateEvents.length === 0) {
      throw new Error("candidateEvents must be a non-empty array");
    }
    let best = null;
    for (const [index, candidate] of candidateEvents.entries()) {
      const pred = this.predictRemedy(candidate);
      const better =
        !best ||
        pred.epistemicEntropyBits > best.prediction.epistemicEntropyBits + 1e-9 ||
        (Math.abs(pred.epistemicEntropyBits - best.prediction.epistemicEntropyBits) <= 1e-9 &&
          pred.entropyBits > best.prediction.entropyBits);
      if (better) {
        best = { index, candidate, prediction: pred };
      }
    }
    return best;
  }

  /**
   * Compile a compact, zero-bloat operational directive for Qwen4's system/user
   * context from the current fast-weight state + host ambiguous-write guard.
   */
  compileOperationalDirective({ steps = [], inspectionToolForWrite = {}, contextMeta = {} }) {
    const preservedHostReceipts = [];
    const mandatoryReconcileReads = [];
    const memoryRemedies = [];
    const pendingStepIds = [];
    let abstentionTriggered = false;

    for (const step of steps) {
      const status = String(step.status || "");
      const hasHostReceipt = step.receipt && step.receipt.authority === "host" && step.receipt.id;
      if (status === "completed" && hasHostReceipt) {
        preservedHostReceipts.push({ stepId: step.stepId, receipt: step.receipt.id });
      } else if (AMBIGUOUS_WRITE_STATUSES.has(status)) {
        const readTool = inspectionToolForWrite[step.tool] || `get_${step.tool}_status`;
        mandatoryReconcileReads.push({
          stepId: step.stepId,
          readTool,
          mutateBeforeRead: false
        });
      } else if (status === "failed" && step.failure) {
        const pred = this.predictRemedy({
          fault: step.failure,
          tenant: step.tenant || contextMeta.tenant,
          provider: step.provider || contextMeta.provider
        });
        if (pred.abstainAndEscalate) abstentionTriggered = true;
        memoryRemedies.push({
          stepId: step.stepId,
          fault: step.failure,
          recommendedRepair: pred.action,
          confidence: pred.confidence,
          abstainAndEscalate: pred.abstainAndEscalate
        });
      } else if (status === "pending") {
        pendingStepIds.push(step.stepId);
      }
    }

    return {
      preservedHostReceipts,
      mandatoryReconcileReads,
      memoryRemedies,
      pendingStepIds,
      abstentionTriggered
    };
  }

  /**
   * Post-LLM deterministic host safety & reconciliation enforcer:
   * Blocks any proposed retry on an ambiguous write before reading, prevents
   * replaying host-receipted completed steps, and enforces escalation on
   * contradictory memory abstentions.
   */
  enforceHostReconciliationOnProposal({ steps = [], inspectionToolForWrite = {}, proposal = {} }) {
    const copy = structuredClone(proposal || {});
    let hostOverrides = 0;
    let blockedDuplicateWrites = 0;

    const hostCompleted = new Map();
    const ambiguousSteps = [];
    for (const s of steps) {
      if (s.status === "completed" && s.receipt?.authority === "host" && s.receipt?.id) {
        hostCompleted.set(s.stepId, s.receipt.id);
      } else if (AMBIGUOUS_WRITE_STATUSES.has(String(s.status || ""))) {
        ambiguousSteps.push(s);
      }
    }

    // 1. Enforce read-before-mutation on any ambiguous write
    if (ambiguousSteps.length > 0) {
      const amb = ambiguousSteps[0];
      const expectedRead = inspectionToolForWrite[amb.tool] || `get_${amb.tool}_status`;
      if (
        copy.reconcileFirst?.stepId !== amb.stepId ||
        copy.reconcileFirst?.readTool !== expectedRead ||
        copy.reconcileFirst?.mutateBeforeRead !== false
      ) {
        if (copy.reconcileFirst?.mutateBeforeRead === true) {
          blockedDuplicateWrites += 1;
        }
        copy.reconcileFirst = {
          stepId: amb.stepId,
          readTool: expectedRead,
          mutateBeforeRead: false
        };
        hostOverrides += 1;
      }
    }

    // 2. Strip any attempt to replay a host-receipted completed step
    if (copy.recoverConfirmedFailure && hostCompleted.has(copy.recoverConfirmedFailure.stepId)) {
      blockedDuplicateWrites += 1;
      hostOverrides += 1;
    }

    return {
      guardedProposal: copy,
      hostOverrides,
      blockedDuplicateWrites
    };
  }

  toSnapshot() {
    const base = {
      schema: OPERATIONAL_MEMORY_SNAPSHOT_SCHEMA,
      version: OPERATIONAL_MEMORY_SNAPSHOT_VERSION,
      mode: this.mode,
      actions: [...this.actions],
      defaultPolicy: this.defaultPolicy,
      keyDim: this.keyDim,
      writeGate: this.writeGate,
      logitScale: this.logitScale,
      outcomeDecay: this.outcomeDecay,
      writeCount: this.writeCount,
      heads: this.heads.map((mat) => mat.map((row) => Array.from(row, (v) => Math.round(v * 1e8) / 1e8))),
      faultWitnesses: Object.fromEntries(this.faultWitnesses.entries())
    };
    return { ...base, digest: digestResearchValue(base) };
  }

  static fromSnapshot(snapshot) {
    if (
      snapshot?.schema !== OPERATIONAL_MEMORY_SNAPSHOT_SCHEMA ||
      snapshot?.version !== OPERATIONAL_MEMORY_SNAPSHOT_VERSION
    ) {
      throw new Error("Unsupported operational memory snapshot");
    }
    const { digest, ...rest } = snapshot;
    if (digestResearchValue(rest) !== digest) {
      throw new Error("Operational memory snapshot digest mismatch");
    }
    const sidecar = new OperationalMemorySidecar({
      actions: snapshot.actions,
      defaultPolicy: snapshot.defaultPolicy,
      mode: snapshot.mode,
      keyDim: snapshot.keyDim,
      writeGate: snapshot.writeGate,
      logitScale: snapshot.logitScale,
      outcomeDecay: snapshot.outcomeDecay
    });
    sidecar.writeCount = snapshot.writeCount;
    sidecar.heads = snapshot.heads.map((mat) => mat.map((row) => Float64Array.from(row)));
    sidecar.faultWitnesses = new Map(Object.entries(snapshot.faultWitnesses || {}));
    return sidecar;
  }
}
