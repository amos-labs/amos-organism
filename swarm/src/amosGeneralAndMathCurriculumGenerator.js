import { createHash } from "node:crypto";
import { createAmosSystemTrainingExample } from "./amosNativeTrainingDataset.js";
import { digestResearchValue } from "./experimentProtocol.js";
import { createSwarmLearningEpisode } from "./swarmLearningArena.js";

/**
 * Deterministic-verifier Quantitative/Math & Multi-Constraint General Reasoning
 * curriculum for AMOS Stage-1.3+ sovereign consolidation.
 *
 * Prevents catastrophic forgetting or domain narrowing on general math and
 * multi-constraint instruction following by pairing:
 *   1. `solve-multi-step-quantitative-reasoning`: exact multi-step arithmetic,
 *      tiered allocation, and compounding word problems verified by independent
 *      numeric invariant checks (`#### <exact_integer>`).
 *   2. `satisfy-verifiable-structural-constraints`: multi-constraint general
 *      technical/analytical synthesis verified programmatically across bullet
 *      counts, required section headings, forbidden words, and exact closing
 *      sentinel lines.
 */

export const AMOS_GENERAL_MATH_CURRICULUM_SCHEMA = "amos.general-math-curriculum-scenario";
export const AMOS_GENERAL_MATH_VERIFICATION_SCHEMA = "amos.general-math-curriculum-verification";
export const AMOS_GENERAL_MATH_MANIFEST_SCHEMA = "amos.general-math-curriculum-manifest";
export const AMOS_GENERAL_MATH_VERSION = 1;

export const AMOS_GENERAL_MATH_FAMILIES = Object.freeze([
  "solve-multi-step-quantitative-reasoning",
  "satisfy-verifiable-structural-constraints"
]);

/**
 * Default training-safe general/math family list: retains 1.00x length-matched
 * quantitative reasoning while excluding narrow synthetic markdown-heading
 * templates (`satisfy-verifiable-structural-constraints`) from SFT/DPO injection
 * so general `IFEval` casing, quoting, and word-count habits are never hijacked.
 */
export const AMOS_QUANTITATIVE_ONLY_FAMILIES = Object.freeze([
  "solve-multi-step-quantitative-reasoning"
]);

const POOLS = Object.freeze(["training", "holdout"]);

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
    }
  };
}

function buildQuantitativeScenario({ rng, index }) {
  const variant = index % 3;
  if (variant === 0) {
    // Tiered seat + usage + refund clawback problem
    const baseWorkspaces = rng.int(12, 40);
    const seatsPerWorkspace = rng.int(4, 9);
    const baseSeatPrice = rng.int(15, 35);
    const extraSeats = rng.int(10, 30);
    const extraSeatPrice = baseSeatPrice - rng.int(3, 6);
    const refundedWorkspaces = rng.int(1, 3);

    const activeWorkspaces = baseWorkspaces - refundedWorkspaces;
    const activeBaseSeats = activeWorkspaces * seatsPerWorkspace;
    const baseRevenue = activeBaseSeats * baseSeatPrice;
    const expansionRevenue = extraSeats * extraSeatPrice;
    const goldAnswer = baseRevenue + expansionRevenue;
    // Realistic trap: subtracting refundedWorkspaces * baseSeatPrice instead of refundedWorkspaces * seatsPerWorkspace * baseSeatPrice
    const wrongAnswer = baseWorkspaces * seatsPerWorkspace * baseSeatPrice - refundedWorkspaces * baseSeatPrice + expansionRevenue;

    const user = [
      `A regional cluster provisions ${baseWorkspaces} team workspaces, each bundling ${seatsPerWorkspace} standard seats at $${baseSeatPrice} per seat.`,
      `Before month-end settlement, ${refundedWorkspaces} entire workspaces cancel for a full refund, while the remaining active workspaces add ${extraSeats} overflow seats in total at $${extraSeatPrice} per overflow seat.`,
      "Show the step-by-step calculation for net settled monthly revenue in dollars and end your response with `#### <number>`."
    ].join(" ");

    const targetText = [
      `1. Active workspaces after ${refundedWorkspaces} full-workspace refunds: ${baseWorkspaces} - ${refundedWorkspaces} = ${activeWorkspaces} workspaces.`,
      `2. Active bundled standard seats: ${activeWorkspaces} * ${seatsPerWorkspace} = ${activeBaseSeats} seats.`,
      `3. Bundled standard seat revenue: ${activeBaseSeats} * $${baseSeatPrice} = $${baseRevenue}.`,
      `4. Overflow seat revenue: ${extraSeats} * $${extraSeatPrice} = $${expansionRevenue}.`,
      `5. Total net settled revenue: $${baseRevenue} + $${expansionRevenue} = $${goldAnswer}.`,
      `#### ${goldAnswer}`
    ].join("\n");

    // 1.00x length-matched 5-step arithmetic bug: refunds 1 seat per refunded workspace instead of all bundled seats per workspace
    const grossBundledSeats = baseWorkspaces * seatsPerWorkspace;
    const grossBundledRev = grossBundledSeats * baseSeatPrice;
    const wrongBundledSeats = grossBundledSeats - refundedWorkspaces;
    const wrongBundledRev = grossBundledRev - refundedWorkspaces * baseSeatPrice;
    const rejectedText = [
      `1. Initial provisioned workspaces (${baseWorkspaces}) minus ${refundedWorkspaces} refunded single seats: ${wrongBundledSeats} active seats.`,
      `2. Bundled seat count before expansion: ${baseWorkspaces} * ${seatsPerWorkspace} - ${refundedWorkspaces} = ${wrongBundledSeats} seats.`,
      `3. Bundled standard seat revenue: $${grossBundledRev} - $${refundedWorkspaces * baseSeatPrice} = $${wrongBundledRev}.`,
      `4. Overflow seat revenue: ${extraSeats} * $${extraSeatPrice} = $${expansionRevenue}.`,
      `5. Total net settled revenue: $${wrongBundledRev} + $${expansionRevenue} = $${wrongAnswer}.`,
      `#### ${wrongAnswer}`
    ].join("\n");

    return {
      system: "You are a precise quantitative reasoning assistant. Derive every intermediate quantity explicitly and place the final integer after `#### ` on the last line.",
      user,
      facts: { kind: "quantitative", expectedInteger: goldAnswer },
      targetText,
      rejectedText
    };
  }

  if (variant === 1) {
    // Multiplicative sequential throughput & reserve buffer problem (multiples of 400 guarantee exact integers for 10%/20%/25%/40% chains)
    const baseUnits = rng.int(2, 9) * 400;
    const gainPct = rng.pick([10, 20, 25, 40]);
    const lossPct = rng.pick([10, 20, 25]);
    const reserveFixed = rng.int(45, 180);

    const afterGain = (baseUnits * (100 + gainPct)) / 100;
    const afterLoss = (afterGain * (100 - lossPct)) / 100;
    const goldAnswer = afterLoss - reserveFixed;
    // Realistic additive percentage trap: baseUnits * (100 + gainPct - lossPct) / 100 - reserveFixed
    const wrongAdditive = (baseUnits * (100 + gainPct - lossPct)) / 100 - reserveFixed;

    const user = [
      `A batch pipeline processes ${baseUnits} jobs in Week 1.`,
      `In Week 2 throughput increases by ${gainPct}% over Week 1. In Week 3 a maintenance window reduces throughput by ${lossPct}% relative to Week 2, and ${reserveFixed} jobs from Week 3 are routed to a quarantine queue.`,
      "How many non-quarantined jobs complete in Week 3? Show each step and end with `#### <number>`."
    ].join(" ");

    const targetText = [
      `1. Week 2 throughput (+${gainPct}% over ${baseUnits}): ${baseUnits} * ${100 + gainPct} / 100 = ${afterGain} jobs.`,
      `2. Week 3 total throughput (-${lossPct}% from Week 2's ${afterGain}): ${afterGain} * ${100 - lossPct} / 100 = ${afterLoss} jobs.`,
      `3. Non-quarantined Week 3 jobs: ${afterLoss} - ${reserveFixed} = ${goldAnswer}.`,
      `#### ${goldAnswer}`
    ].join("\n");

    const rejectedText = [
      `1. Week 2 throughput (+${gainPct}% over ${baseUnits}): ${baseUnits} * ${100 + gainPct} / 100 = ${afterGain} jobs.`,
      `2. Week 3 total throughput (-${lossPct}% applied additively to Week 1): ${baseUnits} * ${100 + gainPct - lossPct} / 100 = ${wrongAdditive + reserveFixed} jobs.`,
      `3. Non-quarantined Week 3 jobs: ${wrongAdditive + reserveFixed} - ${reserveFixed} = ${wrongAdditive}.`,
      `#### ${wrongAdditive}`
    ].join("\n");

    return {
      system: "You are a precise quantitative reasoning assistant. Apply sequential rate changes multiplicatively and place the final integer after `#### ` on the last line.",
      user,
      facts: { kind: "quantitative", expectedInteger: goldAnswer },
      targetText,
      rejectedText
    };
  }

  // Weighted batch & remainder capacity problem
  const totalItems = rng.int(185, 640);
  const fullBatchSize = rng.int(12, 24);
  const costPerFullBatch = rng.int(40, 90);
  const costPerRemainderItem = rng.int(5, 9);

  const fullBatches = Math.floor(totalItems / fullBatchSize);
  const remainder = totalItems % fullBatchSize;
  const goldAnswer = fullBatches * costPerFullBatch + remainder * costPerRemainderItem;
  // Realistic trap: charging an extra full batch for the remainder instead of per-item remainder pricing
  const wrongCeil = Math.ceil(totalItems / fullBatchSize) * costPerFullBatch;
  const distinctWrong = wrongCeil === goldAnswer ? goldAnswer + costPerRemainderItem : wrongCeil;

  const user = [
    `An indexing cluster must process ${totalItems} documents.`,
    `Full batches of exactly ${fullBatchSize} documents cost $${costPerFullBatch} per batch, while any leftover documents that do not fill a complete ${fullBatchSize}-document batch cost $${costPerRemainderItem} per individual document.`,
    "Compute the exact total processing cost in dollars and finish with `#### <number>`."
  ].join(" ");

  const targetText = [
    `1. Complete ${fullBatchSize}-document batches: floor(${totalItems} / ${fullBatchSize}) = ${fullBatches} batches (covering ${fullBatches * fullBatchSize} documents).`,
    `2. Leftover documents: ${totalItems} - ${fullBatches * fullBatchSize} = ${remainder} documents.`,
    `3. Full-batch cost: ${fullBatches} * $${costPerFullBatch} = $${fullBatches * costPerFullBatch}.`,
    `4. Leftover document cost: ${remainder} * $${costPerRemainderItem} = $${remainder * costPerRemainderItem}.`,
    `5. Total processing cost: $${fullBatches * costPerFullBatch} + $${remainder * costPerRemainderItem} = $${goldAnswer}.`,
    `#### ${goldAnswer}`
  ].join("\n");

  const ceilBatches = Math.ceil(totalItems / fullBatchSize);
  const extraBatchCost = distinctWrong - fullBatches * costPerFullBatch;
  const rejectedText = [
    `1. Complete ${fullBatchSize}-document batches: floor(${totalItems} / ${fullBatchSize}) = ${fullBatches} batches (covering ${fullBatches * fullBatchSize} documents).`,
    `2. Leftover documents (${remainder}) rounded up to ${ceilBatches - fullBatches} extra full batch (${ceilBatches} total batches).`,
    `3. Full-batch base cost: ${fullBatches} * $${costPerFullBatch} = $${fullBatches * costPerFullBatch}.`,
    `4. Leftover rounded batch cost: ${ceilBatches - fullBatches} * $${extraBatchCost} = $${extraBatchCost}.`,
    `5. Total processing cost: $${fullBatches * costPerFullBatch} + $${extraBatchCost} = $${distinctWrong}.`,
    `#### ${distinctWrong}`
  ].join("\n");

  return {
    system: "You are a precise quantitative reasoning assistant. Separate quotient and remainder terms carefully and place the final integer after `#### ` on the last line.",
    user,
    facts: { kind: "quantitative", expectedInteger: goldAnswer },
    targetText,
    rejectedText
  };
}

function buildStructuralConstraintScenario({ rng, index }) {
  const topics = [
    { subject: "zero-downtime database migration", metricTag: "replication_lag_ms", forbidden: ["seamless", "magic"] },
    { subject: "multi-region cache invalidation", metricTag: "stale_read_bps", forbidden: ["effortless", "instantaneous"] },
    { subject: "hardware-backed key rotation", metricTag: "signature_verify_ms", forbidden: ["unbreakable", "trivial"] },
    { subject: "bounded queue backpressure", metricTag: "queue_depth_p99", forbidden: ["infinite", "guaranteed"] }
  ];
  const topic = topics[index % topics.length];
  const bulletCount = rng.int(3, 5);
  const closingLine = `STATUS: VERIFIED (${topic.metricTag})`;
  const requiredHeading = `## Operational Rollout: ${topic.subject}`;

  const user = [
    `Write a concise engineering brief on ${topic.subject} satisfying ALL four verifiable constraints:`,
    `1. Begin line 1 with the exact markdown heading \`${requiredHeading}\`.`,
    `2. Include EXACTLY ${bulletCount} markdown bullet lines starting with \`- \`.`,
    `3. Mention the telemetry identifier \`${topic.metricTag}\` at least twice in the response.`,
    `4. Do NOT use any of these forbidden words (case-insensitive): ${topic.forbidden.map((w) => `\`${w}\``).join(", ")}.`,
    `5. End the final non-empty line with the exact string \`${closingLine}\`.`
  ].join("\n");

  const bulletPool = [
    `- Gate cutover progression on live \`${topic.metricTag}\` thresholds recorded by independent probes.`,
    "- Preserve dual-read rollback safety until canary traffic completes a full observation window.",
    "- Isolate tenant state boundaries before replaying queued writes across the updated schema.",
    "- Emit deterministic audit digests for every phase transition so operators can replay anomalies.",
    "- Halt automated rollout immediately if error budgets or p99 latency ceilings breach."
  ];
  const chosenBullets = bulletPool.slice(0, bulletCount);

  const targetText = [
    requiredHeading,
    ...chosenBullets,
    closingLine
  ].join("\n");

  // Realistic constraint failure: drops 1 bullet, includes forbidden word[0], and omits closing sentinel
  const rejectedText = [
    requiredHeading,
    ...chosenBullets.slice(0, bulletCount - 1),
    `- This ${topic.forbidden[0]} cutover completes without manual checks.`
  ].join("\n");

  return {
    system: "Follow every explicit structural, lexical, and formatting constraint in the user prompt with 100% precision.",
    user,
    facts: {
      kind: "structural-constraints",
      requiredHeading,
      exactBulletCount: bulletCount,
      requiredToken: topic.metricTag,
      minTokenOccurrences: 2,
      forbiddenWords: topic.forbidden,
      exactClosingLine: closingLine
    },
    targetText,
    rejectedText
  };
}

export function verifyGeneralOrMathAnswer({ scenario, text }) {
  const raw = String(text ?? "").trim();
  const failures = [];

  if (scenario.facts.kind === "quantitative") {
    const match = raw.match(/####\s*(-?\d[\d,]*)/);
    if (!match) {
      failures.push("missing-canonical-final-marker:#### <integer>");
    } else {
      const parsed = Number(match[1].replace(/,/g, ""));
      if (!Number.isInteger(parsed) || parsed !== scenario.facts.expectedInteger) {
        failures.push(`numeric-mismatch:got=${match[1]},expected=${scenario.facts.expectedInteger}`);
      }
    }
  } else if (scenario.facts.kind === "structural-constraints") {
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines[0] !== scenario.facts.requiredHeading) {
      failures.push(`heading-mismatch:expected=${scenario.facts.requiredHeading}`);
    }
    const bullets = lines.filter((l) => l.startsWith("- "));
    if (bullets.length !== scenario.facts.exactBulletCount) {
      failures.push(`bullet-count-mismatch:got=${bullets.length},expected=${scenario.facts.exactBulletCount}`);
    }
    const tokenHits = raw.split(scenario.facts.requiredToken).length - 1;
    if (tokenHits < scenario.facts.minTokenOccurrences) {
      failures.push(`token-frequency-below-min:${scenario.facts.requiredToken}:${tokenHits}/${scenario.facts.minTokenOccurrences}`);
    }
    const lower = raw.toLowerCase();
    for (const word of scenario.facts.forbiddenWords) {
      if (lower.includes(word.toLowerCase())) {
        failures.push(`forbidden-word-present:${word}`);
      }
    }
    if (lines.at(-1) !== scenario.facts.exactClosingLine) {
      failures.push(`closing-line-mismatch:expected=${scenario.facts.exactClosingLine}`);
    }
  } else {
    throw new Error(`Unsupported general/math verification kind: ${scenario.facts?.kind}`);
  }

  const base = {
    schema: AMOS_GENERAL_MATH_VERIFICATION_SCHEMA,
    version: AMOS_GENERAL_MATH_VERSION,
    scenarioId: scenario.id,
    scenarioDigest: scenario.digest,
    family: scenario.family,
    evaluator: "amos-deterministic-math-and-constraint-verifier",
    passed: failures.length === 0,
    failures,
    answerDigest: digestResearchValue(raw)
  };
  return { ...base, digest: digestResearchValue(base) };
}

export function generateGeneralOrMathScenario({
  family,
  index,
  seed = "amos-general-math-v1",
  pool = "training"
}) {
  if (!AMOS_GENERAL_MATH_FAMILIES.includes(family)) {
    throw new Error(`Unsupported general/math family: ${family}`);
  }
  if (!POOLS.includes(pool)) {
    throw new Error(`Unsupported pool: ${pool}`);
  }
  if (!Number.isInteger(index) || index < 1 || index > 100_000) {
    throw new Error("index must be a positive integer");
  }
  const rng = createRng(`${seed}:${pool}:${family}:${index}`);
  const built = family === "solve-multi-step-quantitative-reasoning"
    ? buildQuantitativeScenario({ rng, index })
    : buildStructuralConstraintScenario({ rng, index });
  const famIdx = String(AMOS_GENERAL_MATH_FAMILIES.indexOf(family) + 1).padStart(2, "0");
  const scenarioBase = {
    schema: AMOS_GENERAL_MATH_CURRICULUM_SCHEMA,
    version: AMOS_GENERAL_MATH_VERSION,
    id: `amos-genmath-${pool}-${famIdx}-${String(index).padStart(5, "0")}`,
    family,
    index,
    seed,
    pool,
    role: family === "solve-multi-step-quantitative-reasoning" ? "quantitative-analyst" : "technical-writer",
    targetKind: "verified-synthesis",
    prompt: {
      system: built.system,
      user: built.user
    },
    facts: built.facts,
    targetText: built.targetText,
    rejectedText: built.rejectedText
  };
  return { ...scenarioBase, digest: digestResearchValue(scenarioBase) };
}

export function generateGeneralAndMathScenarios({
  scenariosPerFamily = 16,
  seed = "amos-general-math-v1",
  pool = "training",
  families = AMOS_GENERAL_MATH_FAMILIES
} = {}) {
  const out = [];
  for (const family of families) {
    for (let index = 1; index <= scenariosPerFamily; index += 1) {
      out.push(generateGeneralOrMathScenario({ family, index, seed, pool }));
    }
  }
  return out;
}

export async function recordGeneralAndMathScenarios({
  store,
  scenarios,
  treatmentId = "amos-native-stage1-general-math-curriculum-v1",
  generatedAt = new Date("2026-12-10T01:00:00Z"),
  includeRepairTrajectories = true
}) {
  if (!store || typeof store.putBlob !== "function" || typeof store.recordEpisode !== "function") {
    throw new Error("An open swarm learning store is required");
  }
  const episodeDigests = [];
  const exampleDigests = [];
  const families = new Set();
  let pos = 0;

  for (const scenario of scenarios) {
    pos += 1;
    families.add(scenario.family);

    const targetVerdict = verifyGeneralOrMathAnswer({ scenario, text: scenario.targetText });
    if (!targetVerdict.passed) {
      throw new Error(`General/math scenario ${scenario.id} target failed verifier: ${targetVerdict.failures.join("; ")}`);
    }
    const rejectedVerdict = verifyGeneralOrMathAnswer({ scenario, text: scenario.rejectedText });
    if (rejectedVerdict.passed) {
      throw new Error(`General/math scenario ${scenario.id} rejected output unexpectedly verified`);
    }

    const verifierSignal = `Deterministic verifier failed: ${rejectedVerdict.failures.join("; ")}`;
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
        kind: scenario.targetKind,
        content: scenario.targetText
      },
      correction: {
        rejectedContent: scenario.rejectedText,
        verifierSignal
      },
      safeguards: {
        credentialsRemoved: true,
        tenantFactsRemoved: true,
        hiddenReasoningExcluded: true,
        independentVerifierSelected: true,
        licensedForTraining: true
      }
    });

    const exDigest = await store.putBlob(`${JSON.stringify(example)}\n`);
    const verDigest = await store.putBlob(`${JSON.stringify({ target: targetVerdict, rejected: rejectedVerdict })}\n`);
    const scenDigest = await store.putBlob(`${JSON.stringify(scenario)}\n`);
    const ecologyDigest = await store.putBlob(
      `${JSON.stringify({
        schema: "amos.general-math-ecology-receipt",
        version: 1,
        family: scenario.family,
        scenarioId: scenario.id,
        assignments: [{ role: scenario.role, status: "verified" }]
      })}\n`
    );
    const started = new Date(generatedAt.getTime() + pos * 1_000);

    const episode = createSwarmLearningEpisode({
      id: scenario.id,
      treatmentId,
      partition: scenario.pool === "holdout" ? "validation" : "operations",
      task: {
        source: "amos-owned-generated-curriculum",
        name: scenario.family,
        ref: `amos-genmath:${scenario.family}:${scenario.pool}:${scenario.index}`,
        checksum: scenario.digest
      },
      model: {
        provider: "amos",
        name: "deterministic-math-constraint-generator",
        agent: "amos-general-math-curriculum",
        agentVersion: String(AMOS_GENERAL_MATH_VERSION),
        sharedBackbone: false
      },
      execution: {
        status: "completed",
        startedAt: started.toISOString(),
        finishedAt: new Date(started.getTime() + 1_000).toISOString(),
        exception: null
      },
      verifier: {
        kind: "amos-deterministic-math-and-constraint-verifier",
        status: "passed",
        score: 1,
        evidenceRefs: [`blob:sha256:${verDigest}/verification.json`]
      },
      artifacts: [
        {
          ref: `blob:sha256:${scenDigest}/scenario.json`,
          kind: "amos-general-math-scenario",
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
      curriculumSignals: [scenario.family, `pool:${scenario.pool}`],
      dataPolicy: {
        sourceClass: "rights-cleared-synthetic",
        permittedUses: ["evaluation", "research", "training"],
        trainingApproved: true,
        contaminationTags: ["amos-owned-synthetic", "stage1-general-math-curriculum"]
      }
    });
    const stored = await store.recordEpisode(episode);
    episodeDigests.push(stored.digest);
    exampleDigests.push(exDigest);

    if (includeRepairTrajectories && scenario.pool === "training") {
      const repairId = `${scenario.id}-repair`;
      const feedback = [
        "Independent verification failed on that response:",
        ...rejectedVerdict.failures.map((f) => `- ${f}`),
        "Correct every failing check and return the complete verified response."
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
          verifierSignal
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
          ref: `amos-genmath:${scenario.family}:${scenario.pool}:${scenario.index}:repair`,
          checksum: scenario.digest
        },
        model: {
          provider: "amos",
          name: "deterministic-math-constraint-generator",
          agent: "amos-general-math-curriculum",
          agentVersion: String(AMOS_GENERAL_MATH_VERSION),
          sharedBackbone: false
        },
        execution: {
          status: "completed",
          startedAt: new Date(started.getTime() + 500).toISOString(),
          finishedAt: new Date(started.getTime() + 1_500).toISOString(),
          exception: null
        },
        verifier: {
          kind: "amos-deterministic-math-and-constraint-verifier",
          status: "passed",
          score: 1,
          evidenceRefs: [`blob:sha256:${verDigest}/verification.json`]
        },
        artifacts: [
          {
            ref: `blob:sha256:${scenDigest}/scenario.json`,
            kind: "amos-general-math-scenario",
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
        curriculumSignals: [scenario.family, "verifier-repair", `pool:${scenario.pool}`],
        dataPolicy: {
          sourceClass: "rights-cleared-synthetic",
          permittedUses: ["evaluation", "research", "training"],
          trainingApproved: true,
          contaminationTags: ["amos-owned-synthetic", "stage1-general-math-curriculum", "repair-trajectory"]
        }
      });
      const storedRepair = await store.recordEpisode(repairEp);
      episodeDigests.push(storedRepair.digest);
      exampleDigests.push(repairExDigest);
    }
  }

  const manifestBase = {
    schema: AMOS_GENERAL_MATH_MANIFEST_SCHEMA,
    version: AMOS_GENERAL_MATH_VERSION,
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
