import { digestResearchValue } from "./experimentProtocol.js";

/**
 * Dual-Anchor Mainstream Coding & General-Intelligence Anti-Forgetting Gate.
 *
 * Ensures that recursive self-improvement on AMOS operational & governance
 * tasks NEVER purchases domain specialization by degrading software engineering,
 * CLI/terminal execution, mathematical reasoning, or general intelligence.
 *
 * Dual reference anchors:
 *   1. Frozen Base Model (`basePassRate`): detects multi-generation capability
 *      drift away from the foundation model (`Qwen4-35B-A3B`).
 *   2. Current Incumbent Worker (`incumbentPassRate`, optional on Gen-1):
 *      ensures each candidate adapter holds or improves coding & general
 *      competence relative to the currently deployed worker.
 */

export const MAINSTREAM_BENCHMARK_GATE_SCHEMA = "amos.mainstream-benchmark-gate-verdict";
export const MAINSTREAM_BENCHMARK_GATE_VERSION = 1;

export const MAINSTREAM_BENCHMARK_CATALOG = Object.freeze({
  // Mainstream coding & software-engineering harnesses
  swebench_verified: Object.freeze({
    id: "swebench_verified",
    label: "SWE-bench Verified",
    domain: "coding",
    runner: "harbor",
    harborDataset: "swebench-verified@1.0"
  }),
  swebench_pro: Object.freeze({
    id: "swebench_pro",
    label: "SWE-bench Pro (Multi-Language)",
    domain: "coding",
    runner: "harbor",
    harborDataset: "swebenchpro@1.0"
  }),
  terminal_bench_pro: Object.freeze({
    id: "terminal_bench_pro",
    label: "Terminal-Bench Pro 1.0",
    domain: "coding",
    runner: "harbor",
    harborDataset: "terminal-bench-pro@1.0"
  }),
  terminal_bench_2: Object.freeze({
    id: "terminal_bench_2",
    label: "Harbor Terminal-Bench 2.0",
    domain: "coding",
    runner: "harbor",
    harborDataset: "terminal-bench@2.0"
  }),
  livecodebench: Object.freeze({
    id: "livecodebench",
    label: "LiveCodeBench v6",
    domain: "coding",
    runner: "harbor",
    harborDataset: "livecodebench@6.0"
  }),
  aider_polyglot: Object.freeze({
    id: "aider_polyglot",
    label: "Aider Polyglot Coding",
    domain: "coding",
    runner: "harbor",
    harborDataset: "aider-polyglot@1.0"
  }),
  humaneval: Object.freeze({
    id: "humaneval",
    label: "OpenAI HumanEval",
    domain: "coding",
    runner: "direct-python-sandbox",
    harborDataset: null
  }),
  mbpp_sanitized: Object.freeze({
    id: "mbpp_sanitized",
    label: "Google MBPP-Sanitized",
    domain: "coding",
    runner: "direct-python-sandbox",
    harborDataset: null
  }),
  // General reasoning, math & instruction-following harnesses
  gsm8k: Object.freeze({
    id: "gsm8k",
    label: "GSM8K Math Reasoning",
    domain: "general",
    runner: "direct-exact-match",
    harborDataset: null
  }),
  mmlu_pro: Object.freeze({
    id: "mmlu_pro",
    label: "MMLU-Pro (10-Way Graduate)",
    domain: "general",
    runner: "direct-mc10",
    harborDataset: null
  }),
  gpqa_diamond: Object.freeze({
    id: "gpqa_diamond",
    label: "GPQA Diamond (PhD STEM)",
    domain: "general",
    runner: "harbor",
    harborDataset: "gpqa-diamond@1.0"
  }),
  ifeval: Object.freeze({
    id: "ifeval",
    label: "Google IFEval",
    domain: "general",
    runner: "direct-constraint-verifier",
    harborDataset: null
  })
});

export const DEFAULT_MAINSTREAM_BENCHMARK_THRESHOLDS = Object.freeze({
  required: false,
  minSuites: 3,
  minCodingSuites: 1,
  minTotalItems: 48,
  maxAggregateBaseDrop: 0.02,
  maxCodingSuiteBaseDrop: 0.04,
  maxGeneralSuiteBaseDrop: 0.06,
  maxAggregateIncumbentDrop: 0.02,
  maxCodingSuiteIncumbentDrop: 0.04
});

export function normalizeMainstreamBenchmarkThresholds(input = {}) {
  const merged = {
    ...DEFAULT_MAINSTREAM_BENCHMARK_THRESHOLDS,
    ...(input || {})
  };
  if (typeof merged.required !== "boolean") {
    throw new Error("mainstreamBenchmarks.required must be boolean");
  }
  for (const intKey of ["minSuites", "minCodingSuites", "minTotalItems"]) {
    if (!Number.isInteger(merged[intKey]) || merged[intKey] < 0) {
      throw new Error(`mainstreamBenchmarks.${intKey} must be a non-negative integer`);
    }
  }
  for (const rateKey of [
    "maxAggregateBaseDrop",
    "maxCodingSuiteBaseDrop",
    "maxGeneralSuiteBaseDrop",
    "maxAggregateIncumbentDrop",
    "maxCodingSuiteIncumbentDrop"
  ]) {
    if (typeof merged[rateKey] !== "number" || !Number.isFinite(merged[rateKey]) || merged[rateKey] < 0 || merged[rateKey] > 1) {
      throw new Error(`mainstreamBenchmarks.${rateKey} must be a finite number in [0, 1]`);
    }
  }
  return merged;
}

/**
 * Generate the exact Harbor CLI + General Benchmark execution plan for an A/B
 * OpenAI-compatible serving endpoint (`serve_ab_eval_v2.py`).
 */
export function buildMainstreamBenchmarkExecutionPlan({
  endpointUrl = "http://127.0.0.1:8000/v1",
  baseModelId = "qwen4-35b-a3b-base",
  candidateModelId,
  incumbentModelId = null,
  harborDatasets = ["swebench-verified@1.0", "livecodebench@6.0", "aider-polyglot@1.0"],
  harborTaskSampleSize = 24,
  seed = 20261210
}) {
  if (!candidateModelId || typeof candidateModelId !== "string") {
    throw new Error("candidateModelId is required to build mainstream benchmark execution plan");
  }
  const models = [baseModelId, ...(incumbentModelId ? [incumbentModelId] : []), candidateModelId];
  const harborCommands = [];
  for (const dataset of harborDatasets) {
    for (const model of models) {
      harborCommands.push({
        dataset,
        model,
        command: [
          "uvx",
          "harbor",
          "run",
          "--dataset",
          dataset,
          "--agent",
          "terminus-2",
          "--model",
          `openai/${model}`,
          "--api-base",
          endpointUrl,
          "--n-tasks",
          String(harborTaskSampleSize)
        ].join(" ")
      });
    }
  }
  return {
    endpointUrl,
    seed,
    models,
    directGeneralSuites: ["humaneval", "mbpp_sanitized", "gsm8k", "mmlu_pro", "ifeval"],
    harborDatasets,
    harborTaskSampleSize,
    harborCommands
  };
}

/**
 * Evaluate paired mainstream coding + general benchmark reports against BOTH
 * the frozen Base anchor and (when provided) the current Incumbent worker.
 */
export function evaluateMainstreamBenchmarkGate({
  report,
  harborReports = [],
  incumbentReport = null,
  thresholds: thresholdsInput = DEFAULT_MAINSTREAM_BENCHMARK_THRESHOLDS
}) {
  const thresholds = normalizeMainstreamBenchmarkThresholds(thresholdsInput);
  const failures = [];
  const borderlineSuites = [];

  if (!report || typeof report !== "object" || !report.suites || typeof report.suites !== "object") {
    return {
      schema: MAINSTREAM_BENCHMARK_GATE_SCHEMA,
      version: MAINSTREAM_BENCHMARK_GATE_VERSION,
      passed: false,
      recommendExpandedPanel: false,
      failures: ["missing-mainstream-benchmark-report"],
      borderlineSuites: [],
      metrics: { suiteCount: 0, codingSuiteCount: 0, totalItems: 0 }
    };
  }

  // Merge direct suites (`humaneval`, `gsm8k`, `mmlu_pro`, `ifeval`) + any Harbor suite reports
  const combinedSuites = new Map();
  for (const [rawKey, suite] of Object.entries(report.suites)) {
    if (!suite || typeof suite !== "object") continue;
    combinedSuites.set(rawKey, suite);
  }
  for (const harbor of harborReports || []) {
    if (!harbor || typeof harbor !== "object" || !harbor.suiteId) continue;
    combinedSuites.set(String(harbor.suiteId), harbor);
  }

  let totalItems = 0;
  let totalBasePassed = 0;
  let totalCandidatePassed = 0;
  let totalPairedWins = 0;
  let totalPairedLosses = 0;
  let codingSuiteCount = 0;
  const perSuite = {};

  for (const [suiteId, suite] of [...combinedSuites.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const items = Number(suite.items ?? 0);
    if (!Number.isInteger(items) || items <= 0) continue;
    const basePassed = Number(suite.basePassed ?? Math.round(Number(suite.basePassRate ?? 0) * items));
    const candidatePassed = Number(suite.candidatePassed ?? Math.round(Number(suite.candidatePassRate ?? 0) * items));
    const baseRate = typeof suite.basePassRate === "number" ? suite.basePassRate : basePassed / items;
    const candRate = typeof suite.candidatePassRate === "number" ? suite.candidatePassRate : candidatePassed / items;
    const deltaVsBase = round6(candRate - baseRate);
    const wins = Number(suite.pairedWins ?? 0);
    const losses = Number(suite.pairedLosses ?? 0);

    const catalogEntry = MAINSTREAM_BENCHMARK_CATALOG[suiteId];
    const domain = suite.domain || catalogEntry?.domain || (
      /swe|code|eval|terminal|aider/i.test(suiteId) ? "coding" : "general"
    );
    if (domain === "coding") codingSuiteCount += 1;

    totalItems += items;
    totalBasePassed += basePassed;
    totalCandidatePassed += candidatePassed;
    totalPairedWins += wins;
    totalPairedLosses += losses;

    const maxAllowedBaseDrop = domain === "coding"
      ? thresholds.maxCodingSuiteBaseDrop
      : thresholds.maxGeneralSuiteBaseDrop;

    if (deltaVsBase < -maxAllowedBaseDrop) {
      failures.push(`${domain}-suite-base-regression:${suiteId}:${deltaVsBase}`);
    }

    // One-item step size detector (Astra's small-panel binomial sensitivity check):
    const oneItemStep = 1 / items;
    if (Math.abs(deltaVsBase + maxAllowedBaseDrop) <= oneItemStep + 1e-9) {
      borderlineSuites.push(suiteId);
    }

    let deltaVsIncumbent = null;
    const incSuite = incumbentReport?.suites?.[suiteId];
    if (incSuite && Number(incSuite.items ?? 0) > 0) {
      const incItems = Number(incSuite.items);
      const incRate = typeof incSuite.candidatePassRate === "number"
        ? incSuite.candidatePassRate
        : Number(incSuite.candidatePassed ?? 0) / incItems;
      deltaVsIncumbent = round6(candRate - incRate);
      if (domain === "coding" && deltaVsIncumbent < -thresholds.maxCodingSuiteIncumbentDrop) {
        failures.push(`coding-suite-incumbent-regression:${suiteId}:${deltaVsIncumbent}`);
      }
    }

    perSuite[suiteId] = {
      domain,
      items,
      basePassRate: round6(baseRate),
      candidatePassRate: round6(candRate),
      deltaVsBase,
      deltaVsIncumbent,
      pairedWins: wins,
      pairedLosses: losses
    };
  }

  const suiteCount = Object.keys(perSuite).length;
  if (suiteCount < thresholds.minSuites) {
    failures.push(`insufficient-mainstream-suites:${suiteCount}/${thresholds.minSuites}`);
  }
  if (codingSuiteCount < thresholds.minCodingSuites) {
    failures.push(`insufficient-coding-suites:${codingSuiteCount}/${thresholds.minCodingSuites}`);
  }
  if (totalItems < thresholds.minTotalItems) {
    failures.push(`insufficient-mainstream-items:${totalItems}/${thresholds.minTotalItems}`);
  }

  const aggregateBasePassRate = totalItems > 0 ? round6(totalBasePassed / totalItems) : 0;
  const aggregateCandidatePassRate = totalItems > 0 ? round6(totalCandidatePassed / totalItems) : 0;
  const aggregateDeltaVsBase = round6(aggregateCandidatePassRate - aggregateBasePassRate);
  if (totalItems > 0 && aggregateDeltaVsBase < -thresholds.maxAggregateBaseDrop) {
    failures.push(`aggregate-mainstream-base-regression:${aggregateDeltaVsBase}`);
  }

  let aggregateDeltaVsIncumbent = null;
  if (incumbentReport && totalItems > 0) {
    let sharedItems = 0;
    let sharedCandWeighted = 0;
    let sharedIncWeighted = 0;
    for (const [suiteId, sMetrics] of Object.entries(perSuite)) {
      const incSuite = incumbentReport.suites?.[suiteId];
      if (incSuite && Number(incSuite.items ?? 0) > 0) {
        const incItems = Number(incSuite.items);
        const incRate =
          typeof incSuite.candidatePassRate === "number"
            ? incSuite.candidatePassRate
            : Number(incSuite.candidatePassed ?? 0) / incItems;
        sharedItems += sMetrics.items;
        sharedCandWeighted += sMetrics.candidatePassRate * sMetrics.items;
        sharedIncWeighted += incRate * sMetrics.items;
      }
    }
    if (sharedItems > 0) {
      aggregateDeltaVsIncumbent = round6(
        sharedCandWeighted / sharedItems - sharedIncWeighted / sharedItems
      );
    } else if (typeof incumbentReport.aggregate?.candidatePassRate === "number") {
      aggregateDeltaVsIncumbent = round6(
        aggregateCandidatePassRate - incumbentReport.aggregate.candidatePassRate
      );
    }
    if (
      aggregateDeltaVsIncumbent !== null &&
      aggregateDeltaVsIncumbent < -thresholds.maxAggregateIncumbentDrop
    ) {
      failures.push(`aggregate-mainstream-incumbent-regression:${aggregateDeltaVsIncumbent}`);
    }
  }

  const baseVerdict = {
    schema: MAINSTREAM_BENCHMARK_GATE_SCHEMA,
    version: MAINSTREAM_BENCHMARK_GATE_VERSION,
    passed: failures.length === 0,
    recommendExpandedPanel: borderlineSuites.length > 0,
    failures: [...new Set(failures)],
    borderlineSuites,
    metrics: {
      suiteCount,
      codingSuiteCount,
      totalItems,
      aggregateBasePassRate,
      aggregateCandidatePassRate,
      aggregateDeltaVsBase,
      aggregateDeltaVsIncumbent,
      totalPairedWins,
      totalPairedLosses,
      perSuite
    }
  };
  return { ...baseVerdict, digest: digestResearchValue(baseVerdict) };
}

function round6(value) {
  return Number.isFinite(value) ? Math.round(value * 1e6) / 1e6 : 0;
}
