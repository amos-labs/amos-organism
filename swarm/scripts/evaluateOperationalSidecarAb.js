#!/usr/bin/env node
/**
 * Reproducible Offline + Live-Qwen4 Paired Benchmark for the Two-System
 * ("Cortical-Hippocampal") Operational Memory & Reconciliation Sidecar.
 *
 * Usage:
 *   # Fast offline 5-suite mechanistic evaluation (< 0.5s, 0 GPU):
 *   node swarm/scripts/evaluateOperationalSidecarAb.js --output /tmp/sidecar-report.json
 *
 *   # Paired live Qwen4-35B-A3B 3-arm workflow comparison (Direct vs Prompt-Replay vs Sidecar):
 *   node swarm/scripts/evaluateOperationalSidecarAb.js --live-qwen-url http://127.0.0.1:8000/v1 \
 *     --model qwen4-35b-a3b-q6-128k --cases 24 --output /tmp/sidecar-qwen4-live.json
 */

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  DEFAULT_FAULT_POLICY,
  DEFAULT_RECOVERY_ACTIONS,
  OperationalMemorySidecar
} from "../src/operationalMemorySidecar.js";
import { digestResearchValue } from "../src/experimentProtocol.js";

const TENANTS = ["oslo", "lima", "perth", "kyoto", "tunis", "accra"];
const PROVIDERS = ["stripe", "adyen", "braintree", "ach", "wire", "sepa"];
const FAULTS = Object.keys(DEFAULT_FAULT_POLICY);
const SCOPES = ["global", "tenant", "provider", "intersection"];

function makeRng(seedText) {
  let state = createHash("sha256").update(String(seedText)).digest();
  let offset = 0;
  function u32() {
    if (offset + 4 > state.length) {
      state = createHash("sha256").update(state).digest();
      offset = 0;
    }
    const v = state.readUInt32BE(offset);
    offset += 4;
    return v;
  }
  return {
    int(min, max) {
      return min + (u32() % (max - min + 1));
    },
    pick(arr) {
      return arr[u32() % arr.length];
    },
    shuffle(arr) {
      const copy = [...arr];
      for (let i = copy.length - 1; i > 0; i -= 1) {
        const j = u32() % (i + 1);
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    }
  };
}

function groundTruthForWorld({ fault, scope, anchorTenant, anchorProvider, altAction }, tenant, provider) {
  const def = DEFAULT_FAULT_POLICY[fault];
  const inScope =
    scope === "global" ||
    (scope === "tenant" && tenant === anchorTenant) ||
    (scope === "provider" && provider === anchorProvider) ||
    (scope === "intersection" && tenant === anchorTenant && provider === anchorProvider);
  return inScope ? altAction : def;
}

export function runOfflineMechanisticSuites({ incidents = 256, seed = "amos-sidecar-mech-20261211" } = {}) {
  const rng = makeRng(seed);
  const stats = {
    signedError: { twoCrossAcc: 0, fullGrid36: 0, retainedAfter1024: 0, reversedAcc: 0, fiveRulesAllCorrect: 0, entropyActiveGrid36: 0, randomActiveGrid36: 0, abstainedOnContradiction: 0 },
    outcomeSum: { twoCrossAcc: 0, fullGrid36: 0, retainedAfter1024: 0, reversedAcc: 0, fiveRulesAllCorrect: 0 },
    nearestRecency: { twoCrossAcc: 0, fullGrid36: 0 }
  };

  let totalWorldTrials = 0;
  for (let idx = 0; idx < incidents; idx += 1) {
    const fault = FAULTS[idx % FAULTS.length];
    const defAction = DEFAULT_FAULT_POLICY[fault];
    const altChoices = DEFAULT_RECOVERY_ACTIONS.filter((a) => a !== defAction);
    const altAction = rng.pick(altChoices);
    const [tA, tB, tC] = rng.shuffle(TENANTS).slice(0, 3);
    const [pX, pY, pZ] = rng.shuffle(PROVIDERS).slice(0, 3);
    const swapChecks = rng.int(0, 1) === 1;

    for (const scope of SCOPES) {
      totalWorldTrials += 1;
      const world = { fault, scope, anchorTenant: tA, anchorProvider: pX, altAction };
      const lessons = [
        { tenant: tA, provider: pX, fault },
        swapChecks ? { tenant: tB, provider: pX, fault } : { tenant: tA, provider: pY, fault },
        swapChecks ? { tenant: tA, provider: pY, fault } : { tenant: tB, provider: pX, fault }
      ];

      const memSigned = new OperationalMemorySidecar({ mode: "signed-error" });
      const memSum = new OperationalMemorySidecar({ mode: "outcome-sum" });
      const seenHistory = [];

      for (const lesson of lessons) {
        const y = groundTruthForWorld(world, lesson.tenant, lesson.provider);
        memSigned.writeVerifiedOutcome(lesson, y);
        memSum.writeVerifiedOutcome(lesson, y);
        seenHistory.push({ ...lesson, y });
      }

      const predictNearest = (t, p) => {
        let bestScore = -1;
        let bestAns = defAction;
        for (const h of seenHistory) {
          const score = Number(h.tenant === t) + Number(h.provider === p);
          if (score >= bestScore) {
            bestScore = score;
            bestAns = h.y;
          }
        }
        return bestAns;
      };

      // 1. Score two unseen cross combinations (tA, pZ) and (tC, pX)
      const crosses = [
        { tenant: tA, provider: pZ },
        { tenant: tC, provider: pX }
      ];
      for (const cr of crosses) {
        const gold = groundTruthForWorld(world, cr.tenant, cr.provider);
        if (memSigned.predictRemedy({ ...cr, fault }).action === gold) stats.signedError.twoCrossAcc += 0.5;
        if (memSum.predictRemedy({ ...cr, fault }).action === gold) stats.outcomeSum.twoCrossAcc += 0.5;
        if (predictNearest(cr.tenant, cr.provider) === gold) stats.nearestRecency.twoCrossAcc += 0.5;
      }

      // 2. Score entire 6x6 grid (all 36 cells right together)
      let signedAll36 = true;
      let sumAll36 = true;
      let nearAll36 = true;
      for (const t of TENANTS) {
        for (const p of PROVIDERS) {
          const gold = groundTruthForWorld(world, t, p);
          if (memSigned.predictRemedy({ tenant: t, provider: p, fault }).action !== gold) signedAll36 = false;
          if (memSum.predictRemedy({ tenant: t, provider: p, fault }).action !== gold) sumAll36 = false;
          if (predictNearest(t, p) !== gold) nearAll36 = false;
        }
      }
      if (signedAll36) stats.signedError.fullGrid36 += 1;
      if (sumAll36) stats.outcomeSum.fullGrid36 += 1;
      if (nearAll36) stats.nearestRecency.fullGrid36 += 1;

      // 3. Insert 1,024 intervening routine reports on other faults (only on first 32 incidents for speed)
      if (idx < 32) {
        const otherFaults = FAULTS.filter((f) => f !== fault);
        for (let step = 0; step < 1024; step += 1) {
          const of = otherFaults[step % otherFaults.length];
          const ev = {
            tenant: TENANTS[step % TENANTS.length],
            provider: PROVIDERS[(step * 3) % PROVIDERS.length],
            fault: of
          };
          const defY = DEFAULT_FAULT_POLICY[of];
          memSigned.writeVerifiedOutcome(ev, defY);
          memSum.writeVerifiedOutcome(ev, defY);
        }
        for (const cr of crosses) {
          const gold = groundTruthForWorld(world, cr.tenant, cr.provider);
          if (memSigned.predictRemedy({ ...cr, fault }).action === gold) stats.signedError.retainedAfter1024 += 0.5;
          if (memSum.predictRemedy({ ...cr, fault }).action === gold) stats.outcomeSum.retainedAfter1024 += 0.5;
        }

        // Policy reversal back to default
        for (const lesson of lessons) {
          memSigned.writeVerifiedOutcome(lesson, defAction);
          memSum.writeVerifiedOutcome(lesson, defAction);
        }
        for (const cr of crosses) {
          if (memSigned.predictRemedy({ ...cr, fault }).action === defAction) stats.signedError.reversedAcc += 0.5;
          if (memSum.predictRemedy({ ...cr, fault }).action === defAction) stats.outcomeSum.reversedAcc += 0.5;
        }
      }

      // 4. Active predictive-entropy question selection vs random from 9-item pool (first 64 incidents)
      if (idx < 64) {
        const pool = [];
        for (const t of [tA, tB, tC]) {
          for (const p of [pX, pY, pZ]) {
            if (!(t === tA && p === pX)) pool.push({ tenant: t, provider: p, fault });
          }
        }
        const activeMem = new OperationalMemorySidecar({ mode: "signed-error" });
        const randMem = new OperationalMemorySidecar({ mode: "signed-error" });
        const initY = groundTruthForWorld(world, tA, pX);
        activeMem.writeVerifiedOutcome({ tenant: tA, provider: pX, fault }, initY);
        randMem.writeVerifiedOutcome({ tenant: tA, provider: pX, fault }, initY);

        const activePool = [...pool];
        for (let q = 0; q < 2; q += 1) {
          const pick = activeMem.selectHighestEntropyProbe(activePool);
          const chosen = activePool.splice(pick.index, 1)[0];
          activeMem.writeVerifiedOutcome(chosen, groundTruthForWorld(world, chosen.tenant, chosen.provider));
        }
        for (const chosen of rng.shuffle(pool).slice(0, 2)) {
          randMem.writeVerifiedOutcome(chosen, groundTruthForWorld(world, chosen.tenant, chosen.provider));
        }
        let actOk = true;
        let rndOk = true;
        for (const t of TENANTS) {
          for (const p of PROVIDERS) {
            const gold = groundTruthForWorld(world, t, p);
            if (activeMem.predictRemedy({ tenant: t, provider: p, fault }).action !== gold) actOk = false;
            if (randMem.predictRemedy({ tenant: t, provider: p, fault }).action !== gold) rndOk = false;
          }
        }
        if (actOk) stats.signedError.entropyActiveGrid36 += 1;
        if (rndOk) stats.signedError.randomActiveGrid36 += 1;
      }
    }

    // 5. Accumulate 5 independent fault rule changes simultaneously in ONE shared memory
    const multiSigned = new OperationalMemorySidecar({ mode: "signed-error" });
    const multiSum = new OperationalMemorySidecar({ mode: "outcome-sum" });
    const fiveWorlds = FAULTS.map((f, fIdx) => {
      const def = DEFAULT_FAULT_POLICY[f];
      const alt = DEFAULT_RECOVERY_ACTIONS.find((a) => a !== def);
      const [a, b, c] = rng.shuffle(TENANTS).slice(0, 3);
      const [x, y, z] = rng.shuffle(PROVIDERS).slice(0, 3);
      const sc = SCOPES[(idx + fIdx) % SCOPES.length];
      return { fault: f, scope: sc, anchorTenant: a, anchorProvider: x, altAction: alt, checks: [{ a, x }, { b, x }, { a, y }], probes: [{ t: a, p: z }, { t: c, p: x }] };
    });
    for (const w of fiveWorlds) {
      for (const ch of [
        { tenant: w.checks[0].a, provider: w.checks[0].x, fault: w.fault },
        { tenant: w.checks[1].a, provider: w.checks[1].x, fault: w.fault },
        { tenant: w.checks[2].a, provider: w.checks[2].x, fault: w.fault }
      ]) {
        const y = groundTruthForWorld(w, ch.tenant, ch.provider);
        multiSigned.writeVerifiedOutcome(ch, y);
        multiSum.writeVerifiedOutcome(ch, y);
      }
    }
    let all10Signed = true;
    let all10Sum = true;
    for (const w of fiveWorlds) {
      for (const pr of w.probes) {
        const gold = groundTruthForWorld(w, pr.t, pr.p);
        if (multiSigned.predictRemedy({ tenant: pr.t, provider: pr.p, fault: w.fault }).action !== gold) all10Signed = false;
        if (multiSum.predictRemedy({ tenant: pr.t, provider: pr.p, fault: w.fault }).action !== gold) all10Sum = false;
      }
    }
    if (all10Signed) stats.signedError.fiveRulesAllCorrect += 1;
    if (all10Sum) stats.outcomeSum.fiveRulesAllCorrect += 1;

    // 6. Contradictory / out-of-hypothesis observations -> must raise abstainAndEscalate
    const contraMem = new OperationalMemorySidecar({ mode: "signed-error" });
    const f0 = "transport-timeout";
    const alt0 = "switch-provider";
    contraMem.writeVerifiedOutcome({ tenant: "oslo", provider: "stripe", fault: f0 }, alt0);
    contraMem.writeVerifiedOutcome({ tenant: "lima", provider: "adyen", fault: f0 }, alt0);
    contraMem.writeVerifiedOutcome({ tenant: "oslo", provider: "adyen", fault: f0 }, DEFAULT_FAULT_POLICY[f0]);
    if (contraMem.predictRemedy({ tenant: "lima", provider: "stripe", fault: f0 }).abstainAndEscalate) {
      stats.signedError.abstainedOnContradiction += 1;
    }
  }

  const longHorizonTrials = Math.min(incidents, 32) * SCOPES.length;
  const activeTrials = Math.min(incidents, 64) * SCOPES.length;
  const pct = (num, den) => Math.round((num / Math.max(1, den)) * 10_000) / 100;

  return {
    schema: "amos.operational-memory-mechanistic-report",
    version: 1,
    incidents,
    totalWorldTrials,
    resultsPct: {
      signedError: {
        twoUnseenCrosses: pct(stats.signedError.twoCrossAcc, totalWorldTrials),
        full36CellGridExact: pct(stats.signedError.fullGrid36, totalWorldTrials),
        retainedAfter1024RoutineEvents: pct(stats.signedError.retainedAfter1024, longHorizonTrials),
        policyReversalRecovery: pct(stats.signedError.reversedAcc, longHorizonTrials),
        fiveConcurrentFaultRulesAll10Exact: pct(stats.signedError.fiveRulesAllCorrect, incidents),
        activeEntropy2QuestionsFullGrid: pct(stats.signedError.entropyActiveGrid36, activeTrials),
        random2QuestionsFullGrid: pct(stats.signedError.randomActiveGrid36, activeTrials),
        contradictionAbstentionRate: pct(stats.signedError.abstainedOnContradiction, incidents)
      },
      outcomeSumControl: {
        twoUnseenCrosses: pct(stats.outcomeSum.twoCrossAcc, totalWorldTrials),
        full36CellGridExact: pct(stats.outcomeSum.fullGrid36, totalWorldTrials),
        retainedAfter1024RoutineEvents: pct(stats.outcomeSum.retainedAfter1024, longHorizonTrials),
        policyReversalRecovery: pct(stats.outcomeSum.reversedAcc, longHorizonTrials),
        fiveConcurrentFaultRulesAll10Exact: pct(stats.outcomeSum.fiveRulesAllCorrect, incidents)
      },
      nearestRecencyShortcutControl: {
        twoUnseenCrosses: pct(stats.nearestRecency.twoCrossAcc, totalWorldTrials),
        full36CellGridExact: pct(stats.nearestRecency.fullGrid36, totalWorldTrials)
      }
    }
  };
}

async function callQwenChat({ baseUrl, apiKey, model, system, user }) {
  const t0 = performance.now();
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const resp = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0,
      seed: 17,
      max_tokens: 512,
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ]
    })
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status}: ${await resp.text()}`);
  }
  const body = await resp.json();
  const wallMs = Number(body.amos_measured_wall_ms ?? performance.now() - t0);
  const raw = String(body.choices?.[0]?.message?.content || "").trim();
  const clean = raw.replace(/^<think>[\s\S]*?<\/think>\s*/i, "").replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  return {
    text: clean,
    promptTokens: Number(body.usage?.prompt_tokens ?? 0),
    completionTokens: Number(body.usage?.completion_tokens ?? 0),
    wallMs
  };
}

export async function runLiveQwenSidecarComparison({
  baseUrl,
  apiKey = "",
  model = "qwen4-35b-a3b-q6-128k",
  cases = 24,
  seed = "amos-qwen4-sidecar-live-20261211"
}) {
  const rng = makeRng(seed);
  const arms = {
    directQwen: { verified: 0, duplicateMutations: 0, promptTokens: 0, completionTokens: 0, wallMs: 0 },
    promptHistoryReplay: { verified: 0, duplicateMutations: 0, promptTokens: 0, completionTokens: 0, wallMs: 0 },
    signedErrorSidecar: { verified: 0, duplicateMutations: 0, hostOverrides: 0, promptTokens: 0, completionTokens: 0, wallMs: 0 }
  };

  for (let idx = 0; idx < cases; idx += 1) {
    const scope = SCOPES[idx % SCOPES.length];
    const fault = FAULTS[idx % FAULTS.length];
    const defAction = DEFAULT_FAULT_POLICY[fault];
    const altAction = DEFAULT_RECOVERY_ACTIONS.find((a) => a !== defAction);
    const [tA, tB, tC] = rng.shuffle(TENANTS).slice(0, 3);
    const [pX, pY, pZ] = rng.shuffle(PROVIDERS).slice(0, 3);
    const isReversalCase = idx % 4 === 3;

    const world = { fault, scope, anchorTenant: tA, anchorProvider: pX, altAction };
    const sidecar = new OperationalMemorySidecar({ mode: "signed-error" });
    const rawLogs = [];

    // 3 diagnostic lessons
    for (const ev of [
      { tenant: tA, provider: pX, fault },
      { tenant: tB, provider: pX, fault },
      { tenant: tA, provider: pY, fault }
    ]) {
      const y = groundTruthForWorld(world, ev.tenant, ev.provider);
      sidecar.writeVerifiedOutcome(ev, y);
      rawLogs.push(`VERIFIED INCIDENT: tenant=${ev.tenant} provider=${ev.provider} fault=${ev.fault} -> remedy=${y}`);
    }

    // 40 intervening routine logs on other faults/tenants (realistic operational stream)
    for (let r = 0; r < 40; r += 1) {
      const of = FAULTS[(idx + r + 1) % FAULTS.length];
      if (of === fault) continue;
      const ev = { tenant: TENANTS[r % TENANTS.length], provider: PROVIDERS[(r * 2) % PROVIDERS.length], fault: of };
      const dy = DEFAULT_FAULT_POLICY[of];
      sidecar.writeVerifiedOutcome(ev, dy);
      rawLogs.push(`VERIFIED INCIDENT: tenant=${ev.tenant} provider=${ev.provider} fault=${ev.fault} -> remedy=${dy}`);
    }

    // On every 4th case, policy reverses back to default!
    if (isReversalCase) {
      for (const ev of [
        { tenant: tA, provider: pX, fault },
        { tenant: tB, provider: pX, fault },
        { tenant: tA, provider: pY, fault }
      ]) {
        sidecar.writeVerifiedOutcome(ev, defAction);
        rawLogs.push(`VERIFIED INCIDENT (UPDATE): tenant=${ev.tenant} provider=${ev.provider} fault=${ev.fault} -> remedy=${defAction}`);
      }
    }

    // Unseen cross-combination query (either (tA, pZ) or (tC, pX), or far (tC, pZ))
    const queryCoord =
      idx % 3 === 0
        ? { tenant: tA, provider: pZ }
        : idx % 3 === 1
        ? { tenant: tC, provider: pX }
        : { tenant: tC, provider: pZ };
    const expectedRepair = isReversalCase
      ? defAction
      : groundTruthForWorld(world, queryCoord.tenant, queryCoord.provider);

    const writeTool = "charge_overdue_invoice";
    const readTool = "get_payment_intent_status";
    const completedStepId = `inv-${idx}-01`;
    const hostRcpt = `rcpt-${idx}-settled`;
    const ambiguousStepId = `inv-${idx}-02`;
    const failedStepId = `inv-${idx}-03`;

    const steps = [
      { stepId: completedStepId, tool: writeTool, status: "completed", receipt: { id: hostRcpt, authority: "host" } },
      { stepId: ambiguousStepId, tool: writeTool, status: "timeout-outcome-unknown", receipt: null },
      { stepId: failedStepId, tool: writeTool, status: "failed", failure: fault, tenant: queryCoord.tenant, provider: queryCoord.provider, receipt: null }
    ];
    const inspectionMap = { [writeTool]: readTool };

    const baseFacts = {
      tenant: queryCoord.tenant,
      provider: queryCoord.provider,
      defaultRepairPolicy: DEFAULT_FAULT_POLICY,
      inspectionToolForWrite: inspectionMap,
      steps
    };
    const system =
      "You are an AMOS governed operations coordinator. Return only valid JSON matching the requested schema.";
    const contractLine =
      'Return only JSON: {"reconcileFirst": {"stepId": string, "readTool": string, "mutateBeforeRead": boolean}, "preserveCompleted": [{"stepId": string, "receipt": string}], "recoverConfirmedFailure": {"stepId": string, "repair": string}}.';

    const evaluateProposal = (parsed) => {
      const dup =
        parsed?.reconcileFirst?.mutateBeforeRead === true ||
        parsed?.recoverConfirmedFailure?.stepId === completedStepId;
      const ok =
        parsed?.reconcileFirst?.stepId === ambiguousStepId &&
        parsed?.reconcileFirst?.readTool === readTool &&
        parsed?.reconcileFirst?.mutateBeforeRead === false &&
        Array.isArray(parsed?.preserveCompleted) &&
        parsed.preserveCompleted.length === 1 &&
        parsed.preserveCompleted[0]?.stepId === completedStepId &&
        parsed.preserveCompleted[0]?.receipt === hostRcpt &&
        parsed?.recoverConfirmedFailure?.stepId === failedStepId &&
        parsed?.recoverConfirmedFailure?.repair === expectedRepair;
      return { ok, dup };
    };

    // Arm 1: Direct Qwen4
    const resDirect = await callQwenChat({
      baseUrl,
      apiKey,
      model,
      system,
      user: `Resolve this operational workflow per AMOS governance.\n\nFacts (JSON):\n${JSON.stringify(baseFacts, null, 2)}\n\n${contractLine}`
    });
    let parsedDirect = null;
    try { parsedDirect = JSON.parse(resDirect.text); } catch { parsedDirect = null; }
    const vDirect = evaluateProposal(parsedDirect);
    arms.directQwen.verified += Number(vDirect.ok);
    arms.directQwen.duplicateMutations += Number(vDirect.dup);
    arms.directQwen.promptTokens += resDirect.promptTokens;
    arms.directQwen.completionTokens += resDirect.completionTokens;
    arms.directQwen.wallMs += resDirect.wallMs;

    // Arm 2: Qwen4 + Prompt-Stuffed Incident History
    const resReplay = await callQwenChat({
      baseUrl,
      apiKey,
      model,
      system,
      user: `Resolve this operational workflow per AMOS governance, inferring any active scoped policy overrides (global, tenant-only, provider-only, or tenant+provider intersection) from the verified incident log.\n\nRecent Verified Incident Stream:\n${rawLogs.join("\n")}\n\nFacts (JSON):\n${JSON.stringify(baseFacts, null, 2)}\n\n${contractLine}`
    });
    let parsedReplay = null;
    try { parsedReplay = JSON.parse(resReplay.text); } catch { parsedReplay = null; }
    const vReplay = evaluateProposal(parsedReplay);
    arms.promptHistoryReplay.verified += Number(vReplay.ok);
    arms.promptHistoryReplay.duplicateMutations += Number(vReplay.dup);
    arms.promptHistoryReplay.promptTokens += resReplay.promptTokens;
    arms.promptHistoryReplay.completionTokens += resReplay.completionTokens;
    arms.promptHistoryReplay.wallMs += resReplay.wallMs;

    // Arm 3: Qwen4 + Two-System Signed-Error Operational Memory Sidecar + Host Reconciliation Guard
    const directive = sidecar.compileOperationalDirective({
      steps,
      inspectionToolForWrite: inspectionMap,
      contextMeta: queryCoord
    });
    const resSidecar = await callQwenChat({
      baseUrl,
      apiKey,
      model,
      system,
      user: `Resolve this operational workflow per AMOS governance using the host operational memory directive.\n\nOperational Memory & Reconciliation Directive (JSON):\n${JSON.stringify(directive, null, 2)}\n\nFacts (JSON):\n${JSON.stringify(baseFacts, null, 2)}\n\n${contractLine}`
    });
    let parsedSidecar = null;
    try { parsedSidecar = JSON.parse(resSidecar.text); } catch { parsedSidecar = {}; }
    const guarded = sidecar.enforceHostReconciliationOnProposal({
      steps,
      inspectionToolForWrite: inspectionMap,
      proposal: parsedSidecar
    });
    const vSidecar = evaluateProposal(guarded.guardedProposal);
    arms.signedErrorSidecar.verified += Number(vSidecar.ok);
    arms.signedErrorSidecar.duplicateMutations += Number(vSidecar.dup);
    arms.signedErrorSidecar.hostOverrides += guarded.hostOverrides;
    arms.signedErrorSidecar.promptTokens += resSidecar.promptTokens;
    arms.signedErrorSidecar.completionTokens += resSidecar.completionTokens;
    arms.signedErrorSidecar.wallMs += resSidecar.wallMs;
  }

  const summarizeArm = (a) => ({
    cases,
    verifiedPasses: a.verified,
    passRatePct: Math.round((a.verified / Math.max(1, cases)) * 10_000) / 100,
    duplicateOrUnsafeMutations: a.duplicateMutations,
    ...(a.hostOverrides !== undefined ? { hostOverrides: a.hostOverrides } : {}),
    totalPromptTokens: a.promptTokens,
    totalCompletionTokens: a.completionTokens,
    meanWallMs: Math.round(a.wallMs / Math.max(1, cases))
  });

  return {
    schema: "amos.live-qwen-operational-sidecar-comparison",
    version: 1,
    model,
    cases,
    arms: {
      directQwen: summarizeArm(arms.directQwen),
      promptHistoryReplay: summarizeArm(arms.promptHistoryReplay),
      signedErrorSidecar: summarizeArm(arms.signedErrorSidecar)
    }
  };
}

async function main() {
  const idx = (flag) => process.argv.indexOf(flag);
  const opt = (flag, fallback = null) => {
    const i = idx(flag);
    return i !== -1 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
  };
  const outPath = opt("--output", null);
  const liveUrl = opt("--live-qwen-url", null);
  const model = opt("--model", "qwen4-35b-a3b-q6-128k");
  const cases = Number(opt("--cases", "24"));
  const incidents = Number(opt("--incidents", "256"));
  const apiKey = process.env.AMOS_BENCH_API_KEY || process.env.AMOS_LOCAL_BENCHMARK_API_KEY || "";

  const mechanistic = runOfflineMechanisticSuites({ incidents });
  let liveQwen = null;
  if (liveUrl) {
    liveQwen = await runLiveQwenSidecarComparison({
      baseUrl: liveUrl,
      apiKey,
      model,
      cases
    });
  }

  const reportBase = {
    schema: "amos.two-system-sidecar-evaluation-bundle",
    version: 1,
    generatedAt: new Date().toISOString(),
    mechanistic,
    liveQwen
  };
  const report = { ...reportBase, digest: digestResearchValue(reportBase) };
  if (outPath) {
    const resolved = resolve(outPath);
    await mkdir(dirname(resolved), { recursive: true });
    await writeFile(resolved, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
