import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { generateCodingCurriculumScenarios, recordCodingCurriculumScenarios } from "../src/amosCodingCurriculumGenerator.js";
import { generateGeneralAndMathScenarios } from "../src/amosGeneralAndMathCurriculumGenerator.js";
import { parseLlamaSlots, runSleepCycle } from "../src/sleepCycle.js";
import {
  createCodingAndMathGradingExecutor,
  createNoveltyGatedConsolidationExecutor,
  createRealEpisodeIntakeExecutor,
  lastStandingOrderErrors,
  lastStandingOrderRuns,
  sleepWorkFromStandingOrders,
  validateStandingOrders
} from "../src/sleepCycleExecutors.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";

const here = dirname(fileURLToPath(import.meta.url));
const swarmRoot = resolve(here, "..");

test("parseLlamaSlots and amos-local-5090-standing-orders-v2.json validate cleanly without hardcoded model lock-in", async () => {
  assert.deepEqual(
    parseLlamaSlots([{ id: 0, is_processing: false, state: 0 }, { id: 1, is_processing: true, state: 1 }]),
    { runningRequests: 1, waitingRequests: 0 }
  );
  assert.deepEqual(
    parseLlamaSlots({ slots: [{ id: 0, state: 1 }, { id: 1, state: 1 }] }),
    { runningRequests: 2, waitingRequests: 0 }
  );

  const rawOrders = JSON.parse(
    await readFile(resolve(swarmRoot, "benchmarks/amos-local-5090-standing-orders-v2.json"), "utf8")
  );
  const validated = validateStandingOrders(rawOrders);
  assert.equal(validated.orders.length, 8);
  for (const order of validated.orders) {
    assert.equal(
      order.payload.modelIds,
      undefined,
      `Standing order ${order.id} must inherit current promoted worker rather than locking a fixed model ID`
    );
  }
  const scheduled = sleepWorkFromStandingOrders(validated);
  assert.equal(scheduled.items.length, 8);
  assert.equal(scheduled.deferred.length, 0);
});

test("on-policy coding-and-math-grading harvests only real attempt-1-fail -> attempt-2-pass self-repairs and yields on foreground load", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amos-so-v2-coding-"));
  try {
    const store = await openSwarmLearningStore(join(dir, "store"));
    const orderId = "rtx5090-coding-math-test";
    const occurrence = 1;
    const seedBase = `${orderId}:${occurrence}`;
    const expectedCoding = generateCodingCurriculumScenarios({
      scenariosPerFamily: 1,
      seed: `${seedBase}:coding`,
      pool: "training"
    });
    const expectedMath = generateGeneralAndMathScenarios({
      scenariosPerFamily: 1,
      seed: `${seedBase}:quant`,
      pool: "training",
      families: ["solve-multi-step-quantitative-reasoning"]
    });
    const byUserPrompt = new Map([
      ...expectedCoding.map((s) => [s.prompt.user, { kind: "coding", scenario: s }]),
      ...expectedMath.map((s) => [s.prompt.user, { kind: "math", scenario: s }])
    ]);

    // Simulate live worker:
    //   - First coding scenario fails Attempt 1 with its buggy code, then repairs on Attempt 2 after traceback!
    //   - Remaining scenarios pass on Attempt 1 (should NOT create noisy DPO pairs under onlyRecoveredPairs=true).
    const firstCodingUser = expectedCoding[0].prompt.user;
    const fakeWorker = {
      model: "qwen4-35b-a3b-stage1-4-r32",
      controlId: "fake-5090-worker",
      async runCase({ messages }) {
        const userPrompt = messages[1].content;
        const entry = byUserPrompt.get(userPrompt);
        assert.ok(entry, "Unexpected scenario prompt");
        const isRepairTurn = messages.length > 2;
        let text;
        if (userPrompt === firstCodingUser && !isRepairTurn) {
          text = entry.scenario.rejectedCode;
        } else if (entry.kind === "coding") {
          text = entry.scenario.targetCode;
        } else {
          text = entry.scenario.targetText;
        }
        return {
          message: { role: "assistant", content: text },
          metrics: { promptTokens: 80, outputTokens: 60, wallMilliseconds: 25 }
        };
      }
    };

    const workers = new Map([[fakeWorker.model, fakeWorker]]);
    const executor = createCodingAndMathGradingExecutor({
      workers,
      harvestStore: store
    });
    const scheduled = sleepWorkFromStandingOrders({
      schema: "amos.swarm-sleep-standing-orders",
      version: 1,
      orders: [
        {
          id: orderId,
          kind: "coding-and-math-grading",
          minimumIntervalHours: 0.2,
          payload: {
            pool: "training",
            codingScenariosPerFamily: 1,
            mathScenariosPerFamily: 1,
            repairAttempts: 1,
            onlyRecoveredPairs: true,
            harvest: true
          }
        }
      ]
    });

    const outcome = await executor(scheduled.items[0]);
    assert.equal(outcome.status, "passed");
    assert.equal(outcome.receipt.reports[0].passRate, 1);
    assert.equal(outcome.receipt.reports[0].recoveredCount, 1);
    assert.equal(outcome.receipt.harvests[0].recorded, 1);
    assert.equal(outcome.receipt.harvests[0].pairs, 1);
    assert.equal(outcome.receipt.harvests[0].verifiedAnswers, 0);

    // Also verify mid-task yield preemption stops remaining scenarios cleanly while preserving partial harvests
    let completedScenarios = 0;
    const yieldingExecutor = createCodingAndMathGradingExecutor({
      workers,
      shouldYield: async () => {
        completedScenarios += 1;
        return completedScenarios >= 2;
      }
    });
    const yieldedOutcome = await yieldingExecutor(scheduled.items[0]);
    assert.equal(yieldedOutcome.receipt.yieldedToLoad, true);
    assert.equal(yieldedOutcome.receipt.fullReports[0].scenarioCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real-episode-intake and novelty-gated-consolidation ignore synthetic rows and trigger cloud GPU only on genuine novelty threshold", async () => {
  const dir = mkdtempSync(join(tmpdir(), "amos-so-v2-novelty-"));
  try {
    const store = await openSwarmLearningStore(join(dir, "store"));
    const watermarkPath = join(dir, "consolidation-watermark.json");
    const tracesPath = join(dir, "organism_traces.jsonl");
    const tenant = "426b4297-73f3-45df-936a-dee3c263fa1b";

    // Seed synthetic rows — these must NEVER count toward novelty-gated GPU spin-up!
    const synthCoding = generateCodingCurriculumScenarios({
      scenariosPerFamily: 2,
      seed: "synth-only-seed",
      pool: "training"
    });
    await recordCodingCurriculumScenarios({ store, scenarios: synthCoding });

    let triggerCalls = 0;
    const noveltyExec = createNoveltyGatedConsolidationExecutor({
      store,
      watermarkPath,
      minNewVerifiedEpisodes: 2,
      onThresholdReached: async (info) => {
        triggerCalls += 1;
        return { launchedGeneration: `gen-${triggerCalls}`, count: info.novelEpisodeCount };
      }
    });

    const orders = validateStandingOrders({
      schema: "amos.swarm-sleep-standing-orders",
      version: 1,
      orders: [
        {
          id: "intake-order",
          kind: "real-episode-intake",
          minimumIntervalHours: 0.1,
          payload: { consentedTenantIds: [tenant] }
        },
        {
          id: "novelty-order",
          kind: "novelty-gated-consolidation",
          minimumIntervalHours: 1,
          payload: { minNewVerifiedEpisodes: 2 }
        }
      ]
    });
    const work = sleepWorkFromStandingOrders(orders);

    // 0 real episodes -> must NOT trigger despite 16 synthetic episodes in store!
    const checkZero = await noveltyExec(work.items[1]);
    assert.equal(checkZero.receipt.triggered, false);
    assert.equal(checkZero.receipt.novelVerifiedEpisodes, 0);
    assert.equal(triggerCalls, 0);

    // Write 1 consented CLI checker-repair trace (emits 2 real episodes: 1-turn SFT+DPO + 2-turn critique-repair!)
    writeFileSync(
      tracesPath,
      `${JSON.stringify({
        schema_version: "amos-organism-trace/v1",
        episode_id: "real-cli-ep-101",
        tenant_id: tenant,
        role: "coding",
        provider: "amos-qwen",
        model: "qwen4-35b-a3b",
        task_digest: "d101",
        verifier_outcome: "passed",
        checks: [{ node: "independent_verification_probe", status: "passed" }],
        training_payload: {
          task_family: "amosd-coding-checker-repair",
          user: "Prevent division by zero in conversion_rate(clicks, conversions).",
          assistant: "```python\ndef conversion_rate(clicks: int, conversions: int) -> float:\n    return 0.0 if clicks <= 0 else conversions / clicks\n```",
          rejected_attempt: "```python\ndef conversion_rate(clicks: int, conversions: int) -> float:\n    return conversions / clicks\n```",
          rejection_reason: "ZeroDivisionError when clicks == 0",
          checker_critique: "Independent verification failed: clicks=0 raised ZeroDivisionError.",
          deidentified: true
        },
        timestamp: 1796900000
      })}\n`,
      "utf8"
    );

    const intakeExec = createRealEpisodeIntakeExecutor({
      store,
      amosdTracesPath: tracesPath,
      consentedTenantIds: [tenant]
    });

    const cycle = await runSleepCycle({
      id: "sleep-v2-test-001",
      items: work.items,
      executors: {
        "real-episode-intake": intakeExec,
        "novelty-gated-consolidation": noveltyExec
      },
      observeLoad: async () => ({ observedAt: new Date(), runningRequests: 0, waitingRequests: 0 })
    });
    assert.equal(cycle.record.totals.passed, 2);
    assert.equal(triggerCalls, 1);

    // Re-running novelty check immediately after watermark update must stay idle (`triggered: false`)!
    const checkAfterWatermark = await noveltyExec(work.items[1]);
    assert.equal(checkAfterWatermark.receipt.triggered, false);
    assert.equal(checkAfterWatermark.receipt.novelVerifiedEpisodes, 0);
    assert.equal(triggerCalls, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lastStandingOrderErrors enforces errorCooldownHours backoff on errored novelty-gated-consolidation to prevent cloud GPU retry loops", () => {
  const orders = validateStandingOrders({
    schema: "amos.swarm-sleep-standing-orders",
    version: 1,
    orders: [
      {
        id: "cloud-consolidation",
        kind: "novelty-gated-consolidation",
        minimumIntervalHours: 1,
        payload: { minNewVerifiedEpisodes: 150 }
      }
    ]
  });
  assert.equal(orders.orders[0].errorCooldownHours, 0.5);

  const erroredLedger = [
    {
      tasks: [
        {
          item: { orderId: "cloud-consolidation" },
          status: "errored",
          startedAt: "2026-12-11T21:00:00.000Z",
          durationMilliseconds: 40 * 60_000 // finished at 21:40Z
        }
      ]
    }
  ];

  // 10 minutes after error finished (21:50Z) -> deferred by error cooldown until 22:10Z
  const blocked = sleepWorkFromStandingOrders(orders, {
    now: new Date("2026-12-11T21:50:00.000Z"),
    lastRunAt: lastStandingOrderRuns(erroredLedger),
    lastErrorAt: lastStandingOrderErrors(erroredLedger)
  });
  assert.equal(blocked.items.length, 0);
  assert.match(blocked.deferred[0].reason, /^error cooldown until 2026-12-11T22:10:00\.000Z$/);

  // 31 minutes after error finished (22:11Z) -> cooldown elapsed, retry allowed
  const due = sleepWorkFromStandingOrders(orders, {
    now: new Date("2026-12-11T22:11:00.000Z"),
    lastRunAt: lastStandingOrderRuns(erroredLedger),
    lastErrorAt: lastStandingOrderErrors(erroredLedger)
  });
  assert.equal(due.items.length, 1);
});
