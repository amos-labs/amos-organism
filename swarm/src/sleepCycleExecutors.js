import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  generateCodingCurriculumScenarios,
  verifyCodingCurriculumAnswer
} from "./amosCodingCurriculumGenerator.js";
import { validateToolCatalog } from "./amosCurriculumGenerator.js";
import {
  AMOS_QUANTITATIVE_ONLY_FAMILIES,
  generateGeneralAndMathScenarios,
  verifyGeneralOrMathAnswer
} from "./amosGeneralAndMathCurriculumGenerator.js";
import { ingestAmosdTracesToStore } from "./amosdTraceBridge.js";
import { compareCurriculumGrading, runCurriculumGrading, scenariosForGrading } from "./curriculumGrading.js";
import { digestResearchValue } from "./experimentProtocol.js";
import { ingestPlatformManifestsToStore } from "./platformContentBridge.js";
import {
  HARVESTED_PAIR_SCHEMA,
  HARVEST_VERSION,
  harvestCurriculumGrading,
  harvestPhaseProbePairs,
  recordHarvestedPairs
} from "./preferencePairHarvest.js";
import { runResearchInference } from "./modelScaffold.js";
import {
  CANDIDATE_WORK_KINDS,
  STANDING_WORK_KINDS,
  createSleepWorkItem,
  createStandingSleepWorkItem
} from "./sleepCycle.js";
import { replayOrganismPolicyArtifacts } from "./swarmOrganismArtifactReplay.js";
import {
  nextOrganismLearningAction,
  recordOrganismLearningGate,
  validateOrganismLearningCandidate
} from "./swarmOrganismLearningCycle.js";
import { runOrganismQwenPhaseProbe } from "./swarmOrganismQwenPhaseProbe.js";

export const PHASE_PROBE_PASS_RATE_FLOOR = 0.75;

/**
 * Turn learning candidates into sleep work. Candidates whose next gate cannot
 * run unattended (full missions, frozen holdouts, canaries) are deferred, not
 * silently dropped.
 */
export function sleepWorkFromCandidates(candidates, { kinds = CANDIDATE_WORK_KINDS } = {}) {
  const items = [];
  const deferred = [];
  for (const input of Array.isArray(candidates) ? candidates : []) {
    const candidate = validateOrganismLearningCandidate(input);
    const action = nextOrganismLearningAction(candidate);
    if (!action) {
      deferred.push({ candidateId: candidate.id, reason: `candidate is ${candidate.status}` });
      continue;
    }
    if (!kinds.includes(action.kind)) {
      deferred.push({
        candidateId: candidate.id,
        reason: `${action.kind} is not sleep-runnable`,
        gate: action.gate
      });
      continue;
    }
    items.push(createSleepWorkItem(action));
  }
  return { items, deferred };
}

/**
 * Candidate registry shared by executors so a cycle can advance one candidate
 * through consecutive gates without re-reading the queue file.
 */
export class SleepCandidateRegistry {
  #candidates = new Map();

  constructor(candidates = []) {
    for (const candidate of candidates) this.put(candidate);
  }

  put(input) {
    const candidate = validateOrganismLearningCandidate(input);
    this.#candidates.set(candidate.id, candidate);
    return candidate;
  }

  take(item) {
    const candidate = this.#candidates.get(item.candidateId);
    if (!candidate) throw new Error(`Unknown candidate ${item.candidateId}`);
    if (candidate.digest !== item.candidateDigest) {
      throw new Error(`Sleep work item ${item.id} references a stale candidate digest`);
    }
    if (candidate.nextGate !== item.gate) {
      throw new Error(`Candidate ${candidate.id} awaits ${candidate.nextGate}, not ${item.gate}`);
    }
    return candidate;
  }

  list() {
    return [...this.#candidates.values()].sort((left, right) => left.id.localeCompare(right.id));
  }
}

/**
 * Artifact replay: host-contract evidence only. Counts as hostContract
 * evaluations, never as verified evaluations, because no verifier grades
 * quality here.
 */
export function createArtifactReplayExecutor({ registry, episodes }) {
  if (!(registry instanceof SleepCandidateRegistry)) {
    throw new Error("Artifact replay executor requires a SleepCandidateRegistry");
  }
  if (!Array.isArray(episodes) || episodes.length === 0) {
    throw new Error("Artifact replay executor requires immutable learning episodes");
  }
  return async function executeArtifactReplay(item) {
    const candidate = registry.take(item);
    const { receipt, candidate: updated } = replayOrganismPolicyArtifacts({ candidate, episodes });
    registry.put(updated);
    return {
      status: receipt.status,
      receiptDigest: receipt.digest,
      evaluations: { hostContract: receipt.metrics.replayCount, verified: 0, modelCalls: 0 },
      candidate: updated,
      receipt
    };
  };
}

/**
 * Real-Qwen phase probes: the substrate answers AMOS-owned missions and a
 * candidate-independent verifier grades every attempt. Each graded run is one
 * verified evaluation. The gate decision is recorded on the candidate with the
 * report digest as its receipt.
 */
export function createQwenPhaseProbeExecutor({
  registry,
  worker,
  missions,
  verifiers,
  maxOutputTokens = 800,
  now = () => new Date(),
  harvestStore = null
}) {
  if (!(registry instanceof SleepCandidateRegistry)) {
    throw new Error("Phase probe executor requires a SleepCandidateRegistry");
  }
  if (!worker || typeof worker.runCase !== "function") {
    throw new Error("Phase probe executor requires a research worker");
  }
  return async function executeQwenPhaseProbes(item) {
    const candidate = registry.take(item);
    const report = await runOrganismQwenPhaseProbe({
      worker,
      missions,
      verifiers,
      candidatePolicy: candidate.policy,
      candidateId: candidate.id,
      maxOutputTokens,
      now
    });
    const feedbackSignals = phaseProbeFeedbackSignals(report);
    const status = report.gate.passed && feedbackSignals.length === 0 ? "passed" : "failed";
    const modelCalls = report.runs.reduce((total, run) => total + run.calls, 0);
    const updated = recordOrganismLearningGate(candidate, {
      id: "real-qwen-phase-probes",
      status,
      evaluator: report.gate.evaluator,
      receiptDigest: report.digest,
      metrics: {
        missionCount: report.protocol.missionCount,
        baselinePassRate: report.baseline.passRate,
        candidatePassRate: report.candidate.passRate,
        passRateLift: report.lift.passRate,
        meanPassedCriterionRateLift: report.lift.meanPassedCriterionRate,
        verifiedRuns: report.runs.length,
        modelCalls,
        verifier: report.protocol.verifier
      },
      feedbackSignals,
      evaluatedAt: now()
    });
    registry.put(updated);
    let harvest = null;
    if (harvestStore) {
      const { pairs } = harvestPhaseProbePairs({ report, missionsById: new Map(missions.map((mission) => [mission.id, mission])) });
      harvest = pairs.length > 0 ? await recordHarvestedPairs({ store: harvestStore, items: pairs, generatedAt: now() }) : { recorded: 0, pairs: 0 };
    }
    return {
      status,
      receiptDigest: report.digest,
      evaluations: { hostContract: 0, verified: report.runs.length, modelCalls },
      candidate: updated,
      receipt: { ...report, harvest }
    };
  };
}

// ---------------------------------------------------------------------------
// Standing orders

export const STANDING_ORDERS_SCHEMA = "amos.swarm-sleep-standing-orders";

/**
 * Standing orders are read from a JSON file the operator owns. Each order names
 * a kind, an id, a payload, and a minimum interval; the daemon issues one work
 * item per due order per cycle. `lastRunAt` comes from the ledger, never from
 * the order file, so an operator cannot mark work done by editing it.
 */
export function sleepWorkFromStandingOrders(
  ordersInput,
  { now = new Date(), lastRunAt = new Map(), lastErrorAt = new Map(), kinds = STANDING_WORK_KINDS } = {}
) {
  const orders = validateStandingOrders(ordersInput);
  const items = [];
  const deferred = [];
  const current = new Date(now).getTime();
  for (const order of orders.orders) {
    if (!kinds.includes(order.kind)) {
      deferred.push({ orderId: order.id, reason: `${order.kind} is not enabled` });
      continue;
    }
    const previous = lastRunAt.get(order.id);
    const dueAt = previous ? Date.parse(previous) + order.minimumIntervalHours * 3_600_000 : 0;
    if (current < dueAt) {
      deferred.push({ orderId: order.id, reason: `not due until ${new Date(dueAt).toISOString()}` });
      continue;
    }
    const lastErrored = lastErrorAt.get(order.id);
    if (lastErrored && order.errorCooldownHours > 0) {
      const cooldownUntil = Date.parse(lastErrored) + order.errorCooldownHours * 3_600_000;
      if (current < cooldownUntil) {
        deferred.push({
          orderId: order.id,
          reason: `error cooldown until ${new Date(cooldownUntil).toISOString()}`
        });
        continue;
      }
    }
    const occurrence = previous ? Math.floor(current / 60_000) : 1;
    items.push(createStandingSleepWorkItem({ kind: order.kind, orderId: order.id, payload: order.payload, occurrence }));
  }
  return { items, deferred };
}

export function validateStandingOrders(input) {
  const source = structuredClone(input);
  if (source?.schema !== STANDING_ORDERS_SCHEMA || source?.version !== 1) throw new Error("Unsupported standing orders file");
  if (!Array.isArray(source.orders)) throw new Error("Standing orders require an orders array");
  const ids = new Set();
  const orders = source.orders.map((order, index) => {
    const id = String(order?.id ?? "").trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(id)) throw new Error(`orders[${index}].id is invalid`);
    if (ids.has(id)) throw new Error(`Duplicate standing order ${id}`);
    ids.add(id);
    if (!STANDING_WORK_KINDS.includes(order.kind)) throw new Error(`orders[${index}].kind is unsupported`);
    const hours = Number(order.minimumIntervalHours ?? 24);
    if (!Number.isFinite(hours) || hours < 0 || hours > 24 * 30) throw new Error(`orders[${index}].minimumIntervalHours is invalid`);
    const defaultErrorCooldown = order.kind === "novelty-gated-consolidation" ? 0.5 : 0;
    const errorCooldownHours = Number(order.errorCooldownHours ?? defaultErrorCooldown);
    if (!Number.isFinite(errorCooldownHours) || errorCooldownHours < 0 || errorCooldownHours > 24 * 30) {
      throw new Error(`orders[${index}].errorCooldownHours is invalid`);
    }
    if (!order.payload || typeof order.payload !== "object") throw new Error(`orders[${index}].payload must be an object`);
    return {
      id,
      kind: order.kind,
      minimumIntervalHours: hours,
      errorCooldownHours,
      payload: order.payload
    };
  });
  return { ...source, orders };
}

/** Derive each standing order's last successful run from the cycle ledger. */
export function lastStandingOrderRuns(records) {
  const last = new Map();
  for (const record of records) {
    for (const task of record.tasks || []) {
      if (!task.item?.orderId || task.status === "errored") continue;
      const previous = last.get(task.item.orderId);
      if (!previous || task.startedAt > previous) last.set(task.item.orderId, task.startedAt);
    }
  }
  return last;
}

/**
 * Derive each standing order's most recent trailing errored attempt (cleared
 * automatically once a newer run of that order succeeds) so cloud consolidation
 * orders back off cleanly instead of rebooting GPUs every poll interval.
 */
export function lastStandingOrderErrors(records) {
  const lastSuccess = lastStandingOrderRuns(records);
  const lastError = new Map();
  for (const record of records) {
    for (const task of record.tasks || []) {
      const orderId = task.item?.orderId;
      if (!orderId || task.status !== "errored") continue;
      const startMs = Date.parse(task.startedAt);
      const durMs = Number(task.durationMilliseconds ?? 0);
      const effectiveErrorIso =
        Number.isFinite(startMs) && Number.isFinite(durMs) && durMs > 0
          ? new Date(startMs + durMs).toISOString()
          : task.startedAt;
      const succeededAt = lastSuccess.get(orderId);
      if (succeededAt && succeededAt >= effectiveErrorIso) continue;
      const previous = lastError.get(orderId);
      if (!previous || effectiveErrorIso > previous) lastError.set(orderId, effectiveErrorIso);
    }
  }
  return lastError;
}

/**
 * Curriculum grading: grade every configured served model ID on the same
 * generated scenarios, compare them, and harvest verified pairs from the
 * training pool. Payload: { modelIds, pool, scenariosPerFamily, seed, families?, repairAttempts? }.
 */
export function createCurriculumGradingExecutor({
  workers,
  catalog: catalogInput,
  harvestStore = null,
  maxOutputTokens = 1_200,
  now = () => new Date(),
  onReport = null,
  shouldYield = null
}) {
  const catalog = validateToolCatalog(catalogInput);
  if (!(workers instanceof Map) || workers.size === 0) throw new Error("Curriculum grading needs a Map of modelId to worker");
  return async function executeCurriculumGrading(item, { signal = null } = {}) {
    const payload = item.payload;
    const modelIds = Array.isArray(payload.modelIds) && payload.modelIds.length > 0 ? payload.modelIds : [...workers.keys()];
    for (const modelId of modelIds) {
      if (!workers.has(modelId)) throw new Error(`No worker is configured for model ${modelId}`);
    }
    const pool = payload.pool ?? "holdout";
    const scenarios = scenariosForGrading({
      catalog,
      pool,
      scenariosPerFamily: payload.scenariosPerFamily ?? 4,
      seed: payload.seed ?? `${item.orderId}:${item.occurrence}`,
      families: payload.families,
      rulebook: payload.rulebook ?? "explicit"
    });
    const scenariosById = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
    const taskAbort = new AbortController();
    if (signal) {
      if (signal.aborted) taskAbort.abort();
      else signal.addEventListener("abort", () => taskAbort.abort(), { once: true });
    }
    let yieldedToLoad = false;
    const onScenario = async () => {
      if (yieldedToLoad || taskAbort.signal.aborted) return;
      if (typeof shouldYield === "function" && (await shouldYield())) {
        yieldedToLoad = true;
        taskAbort.abort();
      }
    };
    const reports = [];
    const harvests = [];
    for (const modelId of modelIds) {
      if (taskAbort.signal.aborted) break;
      const report = await runCurriculumGrading({
        worker: workers.get(modelId),
        scenarios,
        maxOutputTokens,
        repairAttempts: payload.repairAttempts ?? 1,
        now,
        signal: taskAbort.signal,
        onScenario
      });
      reports.push(report);
      if (typeof onReport === "function") await onReport(report, item);
      if (harvestStore && pool === "training" && payload.harvest !== false) {
        const { pairs, verifiedAnswers } = harvestCurriculumGrading({ report, scenariosById });
        const items = [...pairs, ...verifiedAnswers];
        harvests.push(items.length > 0
          ? await recordHarvestedPairs({ store: harvestStore, items, generatedAt: now() })
          : { modelId, recorded: 0, pairs: 0, verifiedAnswers: 0 });
      }
    }
    const comparison = reports.length >= 2 ? compareCurriculumGrading(reports) : null;
    const receipt = {
      schema: "amos.curriculum-grading-cycle-receipt",
      version: 1,
      orderId: item.orderId,
      pool,
      scenarioCount: scenarios.length,
      reports: reports.map(({ modelId, digest, passRate, firstAttemptPassRate, recoveryRate }) => ({ modelId, digest, passRate, firstAttemptPassRate, recoveryRate })),
      comparison,
      harvests,
      yieldedToLoad,
      aborted: taskAbort.signal.aborted === true
    };
    const receiptDigest = digestResearchValue(receipt);
    return {
      status: reports.length === modelIds.length ? "passed" : "failed",
      receiptDigest,
      evaluations: {
        hostContract: 0,
        verified: reports.reduce((total, report) => total + report.interpretation.verifiedEvaluations, 0),
        modelCalls: reports.reduce((total, report) => total + report.interpretation.verifiedEvaluations, 0)
      },
      receipt: { ...receipt, digest: receiptDigest, fullReports: reports }
    };
  };
}

/**
 * On-policy Coding & Quantitative-Math sleep-grading executor.
 *
 * Evaluates the live served Qwen worker on unseen executable Python coding &
 * quantitative reasoning scenarios (`python3 -I` unit tests + deterministic
 * numeric invariants), feeding real tracebacks back on Attempt 2 and harvesting
 * Qwen's OWN Attempt-1-fail -> Attempt-2-pass self-repairs (`onlyRecoveredPairs: true`
 * by default so DPO concentrates strictly on genuine blind spots without
 * injecting synthetic style or length drift).
 */
export function createCodingAndMathGradingExecutor({
  workers,
  harvestStore = null,
  maxOutputTokens = 2_048,
  now = () => new Date(),
  onReport = null,
  shouldYield = null
}) {
  if (!(workers instanceof Map) || workers.size === 0) {
    throw new Error("Coding/math grading needs a Map of modelId to worker");
  }
  return async function executeCodingAndMathGrading(item, { signal = null } = {}) {
    const payload = item.payload || {};
    const modelIds = Array.isArray(payload.modelIds) && payload.modelIds.length > 0
      ? payload.modelIds
      : [...workers.keys()];
    for (const modelId of modelIds) {
      if (!workers.has(modelId)) throw new Error(`No worker is configured for model ${modelId}`);
    }
    const pool = payload.pool ?? "training";
    const codingPerFamily = Number.isInteger(payload.codingScenariosPerFamily)
      ? payload.codingScenariosPerFamily
      : 1;
    const mathPerFamily = Number.isInteger(payload.mathScenariosPerFamily)
      ? payload.mathScenariosPerFamily
      : 1;
    const repairAttempts = Number.isInteger(payload.repairAttempts) ? payload.repairAttempts : 1;
    const onlyRecoveredPairs = payload.onlyRecoveredPairs !== false;
    const seedBase = payload.seed ?? `${item.orderId}:${item.occurrence}`;

    const codingScenarios = codingPerFamily > 0
      ? generateCodingCurriculumScenarios({
          scenariosPerFamily: codingPerFamily,
          seed: `${seedBase}:coding`,
          pool
        }).map((s) => ({ ...s, domainKind: "coding" }))
      : [];
    const mathScenarios = mathPerFamily > 0
      ? generateGeneralAndMathScenarios({
          scenariosPerFamily: mathPerFamily,
          seed: `${seedBase}:quant`,
          pool,
          families: AMOS_QUANTITATIVE_ONLY_FAMILIES
        }).map((s) => ({ ...s, domainKind: "math" }))
      : [];
    const allScenarios = [...codingScenarios, ...mathScenarios];

    const taskAbort = new AbortController();
    if (signal) {
      if (signal.aborted) taskAbort.abort();
      else signal.addEventListener("abort", () => taskAbort.abort(), { once: true });
    }
    let yieldedToLoad = false;
    const reports = [];
    const harvests = [];
    let totalCalls = 0;

    for (const modelId of modelIds) {
      if (taskAbort.signal.aborted) break;
      const worker = workers.get(modelId);
      const runs = [];
      const harvestedItems = [];

      for (const scenario of allScenarios) {
        if (taskAbort.signal.aborted) break;
        const attempts = [];
        let prevFail = null;

        for (let attempt = 0; attempt <= repairAttempts; attempt += 1) {
          const messages = [
            { role: "system", content: scenario.prompt.system },
            { role: "user", content: scenario.prompt.user }
          ];
          if (prevFail) {
            messages.push({ role: "assistant", content: prevFail.answerText });
            messages.push({
              role: "user",
              content: [
                "Independent verification failed on that response:",
                ...prevFail.failures.map((f) => `- ${f}`),
                scenario.domainKind === "coding"
                  ? "Fix the defect and return the complete corrected Python implementation inside a ```python block."
                  : "Correct the calculation step by step and end with `#### <exact_integer>`."
              ].join("\n")
            });
          }

          const obs = await runResearchInference({
            worker,
            caseId: `coding-math-${scenario.id}-attempt-${attempt + 1}`,
            messages,
            dataManifestDigest: scenario.digest,
            repetition: 1,
            maxOutputTokens,
            answerReserveTokens: Math.max(128, Math.floor(maxOutputTokens / 4)),
            promptSessionId: `coding-math-${worker.model}-${scenario.id}`,
            signal: taskAbort.signal
          });
          totalCalls += 1;
          const answerText = extractVisibleText(obs.message);
          let verif;
          let failures;
          if (scenario.domainKind === "coding") {
            verif = verifyCodingCurriculumAnswer({ scenario, codeText: answerText });
            failures = verif.passed ? [] : [verif.failureDetail || "python-unit-test-failed"];
          } else {
            verif = verifyGeneralOrMathAnswer({ scenario, text: answerText });
            failures = verif.failures || [];
          }
          attempts.push({
            attempt: attempt + 1,
            answerText,
            passed: verif.passed,
            verificationDigest: verif.digest,
            failures
          });
          if (verif.passed) break;
          prevFail = { answerText, failures };
        }

        const first = attempts[0];
        const last = attempts.at(-1);
        const recovered = !first.passed && last.passed;
        runs.push({
          scenarioId: scenario.id,
          scenarioDigest: scenario.digest,
          family: scenario.family,
          domainKind: scenario.domainKind,
          passed: last.passed,
          firstAttemptPassed: first.passed,
          recovered,
          calls: attempts.length
        });

        if (harvestStore && pool === "training" && payload.harvest !== false && last.passed) {
          const baseItem = {
            schema: HARVESTED_PAIR_SCHEMA,
            version: HARVEST_VERSION,
            source: "coding-and-math-grading",
            modelId,
            reportDigest: scenario.digest,
            scenarioId: scenario.id,
            scenarioDigest: scenario.digest,
            family: scenario.family,
            role: scenario.role,
            targetKind: scenario.targetKind,
            prompt: { system: scenario.prompt.system, user: scenario.prompt.user },
            chosen: { text: last.answerText, verificationDigest: last.verificationDigest }
          };
          if (recovered && first.answerText && first.answerText !== last.answerText) {
            const pairObj = {
              ...baseItem,
              kind: "recovered-pair",
              rejected: {
                text: first.answerText,
                verificationDigest: first.verificationDigest,
                failures: first.failures
              }
            };
            harvestedItems.push({ ...pairObj, digest: digestResearchValue(pairObj) });
          } else if (!onlyRecoveredPairs) {
            const ansObj = {
              ...baseItem,
              kind: "verified-answer",
              rejected: null
            };
            harvestedItems.push({ ...ansObj, digest: digestResearchValue(ansObj) });
          }
        }

        if (!yieldedToLoad && !taskAbort.signal.aborted && typeof shouldYield === "function" && (await shouldYield())) {
          yieldedToLoad = true;
          taskAbort.abort();
        }
      }

      const passCount = runs.filter((r) => r.passed).length;
      const firstPassCount = runs.filter((r) => r.firstAttemptPassed).length;
      const recoveredCount = runs.filter((r) => r.recovered).length;
      const modelReportBase = {
        schema: "amos.coding-and-math-grading-report",
        version: 1,
        modelId,
        pool,
        scenarioCount: runs.length,
        passRate: runs.length > 0 ? Math.round((passCount / runs.length) * 10_000) / 10_000 : 0,
        firstAttemptPassRate: runs.length > 0 ? Math.round((firstPassCount / runs.length) * 10_000) / 10_000 : 0,
        recoveredCount,
        runs
      };
      const modelReport = { ...modelReportBase, digest: digestResearchValue(modelReportBase) };
      reports.push(modelReport);
      if (typeof onReport === "function") await onReport(modelReport, item);

      if (harvestStore && pool === "training" && payload.harvest !== false) {
        harvests.push(
          harvestedItems.length > 0
            ? await recordHarvestedPairs({
                store: harvestStore,
                items: harvestedItems,
                treatmentId: "amos-native-on-policy-coding-math-harvest-v1",
                generatedAt: now()
              })
            : { modelId, recorded: 0, pairs: 0, verifiedAnswers: 0 }
        );
      }
    }

    const receiptBase = {
      schema: "amos.coding-and-math-grading-cycle-receipt",
      version: 1,
      orderId: item.orderId,
      pool,
      scenarioCount: allScenarios.length,
      reports: reports.map(({ modelId, digest, passRate, firstAttemptPassRate, recoveredCount }) => ({
        modelId,
        digest,
        passRate,
        firstAttemptPassRate,
        recoveredCount
      })),
      harvests,
      yieldedToLoad,
      aborted: taskAbort.signal.aborted === true
    };
    const receiptDigest = digestResearchValue(receiptBase);
    return {
      status: reports.length === modelIds.length ? "passed" : "failed",
      receiptDigest,
      evaluations: { hostContract: 0, verified: totalCalls, modelCalls: totalCalls },
      receipt: { ...receiptBase, digest: receiptDigest, fullReports: reports }
    };
  };
}

/**
 * Zero-GPU-cost standing-order executor that ingests newly arrived consented
 * workstation CLI coding/checker-repair traces (`organism_traces.jsonl`) and
 * KMS-signed Platform Mission manifests into the local learning store.
 */
export function createRealEpisodeIntakeExecutor({
  store,
  amosdTracesPath = null,
  consentedTenantIds = [],
  platformManifestEvents = null,
  platformContentFetcher = null
}) {
  if (!store) throw new Error("Real episode intake requires an open swarm learning store");
  return async function executeRealEpisodeIntake(item) {
    const payload = item.payload || {};
    const tracesPath = payload.amosdTracesPath || amosdTracesPath;
    const tenants = Array.isArray(payload.consentedTenantIds) && payload.consentedTenantIds.length > 0
      ? payload.consentedTenantIds
      : consentedTenantIds;

    let cliIntake = { scanned: 0, ingested: 0, skipped: [] };
    if (tracesPath && existsSync(tracesPath) && tenants.length > 0) {
      cliIntake = await ingestAmosdTracesToStore({
        tracesPath,
        store,
        consentedTenantIds: tenants
      });
    }

    let platformIntake = null;
    if (Array.isArray(platformManifestEvents) && platformManifestEvents.length > 0 && platformContentFetcher) {
      platformIntake = await ingestPlatformManifestsToStore({
        events: platformManifestEvents,
        fetchManifest: platformContentFetcher,
        store,
        consentedTenantIds: tenants
      });
    }

    const receiptBase = {
      schema: "amos.real-episode-intake-cycle-receipt",
      version: 1,
      orderId: item.orderId,
      cliTracesScanned: cliIntake.scanned ?? 0,
      cliEpisodesIngested: cliIntake.ingested ?? 0,
      platformEpisodesIngested: platformIntake?.ingested ?? 0
    };
    const receiptDigest = digestResearchValue(receiptBase);
    return {
      status: "passed",
      receiptDigest,
      evaluations: {
        hostContract: (cliIntake.ingested ?? 0) + (platformIntake?.ingested ?? 0),
        verified: (cliIntake.ingested ?? 0) + (platformIntake?.ingested ?? 0),
        modelCalls: 0
      },
      receipt: { ...receiptBase, digest: receiptDigest }
    };
  };
}

/**
 * Novelty-gated cloud consolidation trigger.
 *
 * Counts distinct non-synthetic verified episodes in `store` (`sourceClass !== "rights-cleared-synthetic"`
 * — i.e., real CLI checker repairs, real KMS Platform Missions, and on-policy
 * 5090 self-repairs) that were NOT present in the last consolidation watermark.
 * Keeps cloud GPUs powered off (`triggered: false`) until `novelEpisodeCount >= minNewVerifiedEpisodes`.
 */
export function createNoveltyGatedConsolidationExecutor({
  store,
  watermarkPath,
  minNewVerifiedEpisodes = 150,
  onThresholdReached = null,
  now = () => new Date()
}) {
  if (!store) throw new Error("Novelty-gated consolidation requires an open swarm learning store");
  if (!watermarkPath) throw new Error("Novelty-gated consolidation requires a watermarkPath");
  return async function executeNoveltyGatedConsolidation(item) {
    const payload = item.payload || {};
    const threshold = Number.isInteger(payload.minNewVerifiedEpisodes)
      ? payload.minNewVerifiedEpisodes
      : minNewVerifiedEpisodes;
    if (!Number.isInteger(threshold) || threshold < 1) {
      throw new Error("minNewVerifiedEpisodes must be a positive integer");
    }

    let previousDigests = new Set();
    if (existsSync(watermarkPath)) {
      const saved = JSON.parse(await readFile(watermarkPath, "utf8"));
      if (Array.isArray(saved.consolidatedEpisodeDigests)) {
        previousDigests = new Set(saved.consolidatedEpisodeDigests);
      }
    }

    const allEpisodes = await store.listEpisodes();
    const eligibleRealAndOnPolicy = allEpisodes.filter(
      (ep) =>
        ep.verifier?.status === "passed" &&
        ep.dataPolicy?.trainingApproved === true &&
        ep.dataPolicy?.sourceClass !== "rights-cleared-synthetic"
    );
    const novelEpisodes = eligibleRealAndOnPolicy.filter((ep) => !previousDigests.has(ep.digest));
    const novelCount = novelEpisodes.length;
    let triggered = false;
    let launchReceipt = null;

    if (novelCount >= threshold) {
      triggered = true;
      if (typeof onThresholdReached === "function") {
        launchReceipt = await onThresholdReached({
          novelEpisodeCount: novelCount,
          totalEligibleCount: eligibleRealAndOnPolicy.length,
          threshold,
          orderId: item.orderId
        });
      }
      const nextWatermark = {
        schema: "amos.consolidation-novelty-watermark",
        version: 1,
        updatedAt: now().toISOString(),
        threshold,
        novelEpisodesConsolidated: novelCount,
        consolidatedEpisodeDigests: eligibleRealAndOnPolicy.map((ep) => ep.digest).sort()
      };
      await mkdir(dirname(watermarkPath), { recursive: true });
      await writeFile(watermarkPath, `${JSON.stringify(nextWatermark, null, 2)}\n`, "utf8");
    }

    const receiptBase = {
      schema: "amos.novelty-gated-consolidation-receipt",
      version: 1,
      orderId: item.orderId,
      threshold,
      totalEligibleRealAndOnPolicyEpisodes: eligibleRealAndOnPolicy.length,
      novelVerifiedEpisodes: novelCount,
      triggered,
      reason: triggered ? "novelty-threshold-reached" : "below-novelty-threshold",
      launchReceipt
    };
    const receiptDigest = digestResearchValue(receiptBase);
    return {
      status: "passed",
      receiptDigest,
      evaluations: { hostContract: 0, verified: novelCount, modelCalls: 0 },
      receipt: { ...receiptBase, digest: receiptDigest }
    };
  };
}

function extractVisibleText(message) {
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map(({ text }) => text)
      .join("\n")
      .trim();
  }
  return "";
}

export function phaseProbeFeedbackSignals(report) {
  const signals = [];
  if (report.candidate.passRate < PHASE_PROBE_PASS_RATE_FLOOR) signals.push("phase-probe-pass-rate-below-floor");
  if (report.candidate.passRate < report.baseline.passRate) signals.push("phase-probe-regressed-versus-baseline");
  if (report.candidate.receiptGatedCredit !== true) signals.push("unreceipted-credit");
  if (report.candidate.exactPolicyConsumed !== true) signals.push("policy-digest-drift");
  return signals;
}

/**
 * Persisted queue written after every cycle so the next cycle (or a human)
 * resumes from advanced candidates rather than replaying finished gates.
 */
export const SLEEP_QUEUE_SCHEMA = "amos.swarm-sleep-queue";
export const SLEEP_QUEUE_VERSION = 1;

export const ACCEPTED_SOURCE_QUEUES = Object.freeze([
  "amos.swarm-organism-promotion-queue",
  "amos.swarm-organism-artifact-replay-queue",
  SLEEP_QUEUE_SCHEMA
]);

export function candidatesFromSourceQueue(queue) {
  if (!ACCEPTED_SOURCE_QUEUES.includes(queue?.schema) || queue?.version !== 1) {
    throw new Error("Unsupported candidate queue for the sleep cycle");
  }
  if (queue.automaticallyPromoted !== false) {
    throw new Error("A candidate queue cannot arrive pre-promoted");
  }
  if (!Array.isArray(queue.candidates)) throw new Error("Candidate queue has no candidates");
  return queue.candidates.map(validateOrganismLearningCandidate);
}

export function createSleepQueue({ registry, sourceQueueDigest, deferred, cycleRecordDigest, generatedAt = new Date() }) {
  const candidates = registry.list();
  const base = {
    schema: SLEEP_QUEUE_SCHEMA,
    version: SLEEP_QUEUE_VERSION,
    generatedAt: new Date(generatedAt).toISOString(),
    sourceQueueDigest,
    cycleRecordDigest,
    automaticallyPromoted: false,
    candidates,
    deferred,
    nextActions: candidates.map(nextOrganismLearningAction).filter(Boolean)
  };
  return { ...base, digest: digestResearchValue(base) };
}
