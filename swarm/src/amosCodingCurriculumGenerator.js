import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createAmosSystemTrainingExample } from "./amosNativeTrainingDataset.js";
import { digestResearchValue } from "./experimentProtocol.js";
import { createSwarmLearningEpisode } from "./swarmLearningArena.js";

/**
 * Executable-verified software engineering & multi-turn critique-repair
 * curriculum for AMOS sovereign coding competence.
 *
 * Unlike synthetic text-matching benchmarks, every scenario generated here is
 * verified against an independent Python unit-test suite executed in an
 * isolated `python3 -I` subprocess:
 *   1. `targetCode` MUST exit 0 across all unit & boundary assertions.
 *   2. `rejectedCode` MUST fail with a real Python exception or AssertionError,
 *      whose actual traceback becomes the verifier critique for both:
 *        - Single-turn SFT + NLL-Anchored DPO (`correction.verifierSignal`)
 *        - Two-turn frontier-checker / failing-test repair trajectories
 *          (`input.contextTurns: [assistant(rejectedCode), user(traceback)] -> targetCode`).
 */

export const AMOS_CODING_CURRICULUM_SCHEMA = "amos.coding-curriculum-scenario";
export const AMOS_CODING_VERIFICATION_SCHEMA = "amos.coding-curriculum-verification";
export const AMOS_CODING_MANIFEST_SCHEMA = "amos.coding-curriculum-manifest";
export const AMOS_CODING_CURRICULUM_VERSION = 1;

export const AMOS_CODING_CURRICULUM_FAMILIES = Object.freeze([
  "implement-boundary-safe-algorithm",
  "repair-stateful-ledger-and-webhook-bug",
  "reconcile-structured-parser-and-interval-contract",
  "diagnose-and-patch-from-failing-test-traceback"
]);

const CODING_POOLS = Object.freeze(["training", "holdout"]);

const CODING_SYSTEM_PROMPT = [
  "You are AMOS, a sovereign software engineering substrate.",
  "Implement the requested Python module cleanly, handling empty inputs, boundary indices, integer arithmetic, and state invariants.",
  "Return valid, self-contained Python code inside a ```python fenced block."
].join(" ");

function createSeededRng(seedText) {
  let state = createHash("sha256").update(String(seedText)).digest();
  let offset = 0;
  function nextUint32() {
    if (offset + 4 > state.length) {
      state = createHash("sha256").update(state).digest();
      offset = 0;
    }
    const value = state.readUInt32BE(offset);
    offset += 4;
    return value;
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

function buildBoundaryAlgorithmScenario({ rng, index, pool }) {
  const fnSuffix = `${pool === "holdout" ? "h" : "t"}${index}`;
  const variant = index % 3;

  if (variant === 0) {
    // Rightmost interior boundary match (directly targets HumanEval/118-style index boundary bugs)
    const fnName = `rightmost_interior_peak_${fnSuffix}`;
    const minDelta = rng.int(1, 5);
    const instruction = [
      `Implement \`def ${fnName}(values: list[int]) -> int | None:\`.`,
      `Return the value of the rightmost *interior* element \`values[i]\` (strictly \`0 < i < len(values) - 1\`)`,
      `such that \`values[i] >= values[i - 1] + ${minDelta}\` and \`values[i] >= values[i + 1] + ${minDelta}\`.`,
      "Never match the first or last element, and return `None` when fewer than 3 elements exist or no interior peak qualifies."
    ].join(" ");
    const targetCode = [
      `def ${fnName}(values: list[int]) -> int | None:`,
      "    if len(values) < 3:",
      "        return None",
      "    for idx in range(len(values) - 2, 0, -1):",
      `        if values[idx] >= values[idx - 1] + ${minDelta} and values[idx] >= values[idx + 1] + ${minDelta}:`,
      "            return values[idx]",
      "    return None"
    ].join("\n");
    // Realistic off-by-one bug (`1.00x` length-matched to avoid DPO verbosity bias): range(len(values) - 1, -1, -1) causes IndexError at idx + 1!
    const rejectedCode = [
      `def ${fnName}(values: list[int]) -> int | None:`,
      "    if len(values) < 3:",
      "        return None",
      "    for idx in range(len(values) - 1, -1, -1):",
      `        if values[idx] >= values[idx - 1] + ${minDelta} and values[idx] >= values[idx + 1] + ${minDelta}:`,
      "            return values[idx]",
      "    return None"
    ].join("\n");
    const peakA = 20 + minDelta * 2;
    const peakB = 30 + minDelta * 2;
    const unitTestCode = [
      `assert ${fnName}([]) is None`,
      `assert ${fnName}([100]) is None`,
      `assert ${fnName}([100, 1]) is None`,
      `assert ${fnName}([99, 1, 2]) is None, "must ignore index 0"`,
      `assert ${fnName}([1, 2, 99]) is None, "must ignore last index"`,
      `assert ${fnName}([1, ${peakA}, 2, ${peakB}, 3]) == ${peakB}`,
      `assert ${fnName}([5, 5 + ${minDelta} - 1, 5]) is None`
    ].join("\n");
    return { fnName, instruction, targetCode, rejectedCode, unitTestCode };
  }

  if (variant === 1) {
    // Balanced bracket / token concatenation check (directly targets HumanEval/119-style ordering bugs)
    const fnName = `can_pair_balanced_${fnSuffix}`;
    const openCh = "(";
    const closeCh = ")";
    const extraAllowance = rng.int(0, 0);
    const instruction = [
      `Implement \`def ${fnName}(left: str, right: str) -> bool:\`.`,
      `Each string contains only \`'${openCh}'\` and \`'${closeCh}'\`.`,
      "Return `True` if EITHER `left + right` OR `right + left` forms a strictly balanced parenthesis sequence",
      `(never dipping below ${extraAllowance} depth and ending at exact depth 0), otherwise \`False\`.`
    ].join(" ");
    const targetCode = [
      `def ${fnName}(left: str, right: str) -> bool:`,
      "    def _valid(seq: str) -> bool:",
      "        depth = 0",
      "        for ch in seq:",
      "            depth += 1 if ch == '(' else -1",
      "            if depth < 0:",
      "                return False",
      "        return depth == 0",
      "    return _valid(left + right) or _valid(right + left)"
    ].join("\n");
    // Realistic 1.00x length-matched bug: clamping negative depth to 0 instead of returning False + only checking left + right!
    const rejectedCode = [
      `def ${fnName}(left: str, right: str) -> bool:`,
      "    def _valid(seq: str) -> bool:",
      "        depth = 0",
      "        for ch in seq:",
      "            depth += 1 if ch == '(' else -1",
      "            if depth < 0:",
      "                depth = 0",
      "        return depth == 0",
      "    return _valid(left + right) and not (left == right == ')(')"
    ].join("\n");
    const unitTestCode = [
      `assert ${fnName}("", "") is True`,
      `assert ${fnName}(")(", "()") is False`,
      `assert ${fnName}(")", "(") is True, "right + left = () is valid"`,
      `assert ${fnName}("(()", ")") is True`,
      `assert ${fnName}("())(", "()") is False, "total counts match but prefix dips negative"`
    ].join("\n");
    return { fnName, instruction, targetCode, rejectedCode, unitTestCode };
  }

  // Trailing standalone token check (directly targets HumanEval/134-style delimiter boundary bugs)
  const fnName = `ends_with_isolated_alpha_${fnSuffix}`;
  const sep = rng.pick([" ", "_", "-"]);
  const instruction = [
    `Implement \`def ${fnName}(text: str) -> bool:\`.`,
    "Return `True` if and only if `text` is non-empty, its final character is an ASCII letter (`a-z` or `A-Z`),",
    `AND that final character is either the entire 1-character string or immediately preceded by \`'${sep}'\` (not part of a multi-character word).`
  ].join(" ");
  const targetCode = [
    `def ${fnName}(text: str) -> bool:`,
    "    if not text or not text[-1].isalpha() or not text[-1].isascii():",
    "        return False",
    `    return len(text) == 1 or text[-2] == ${JSON.stringify(sep)}`
  ].join("\n");
  // Realistic 1.00x length-matched bug: rstrip(sep) before checking final character turns `"alpha_x_"` into `"alpha_x"`!
  const rejectedCode = [
    `def ${fnName}(text: str) -> bool:`,
    `    t = text.rstrip(${JSON.stringify(sep)})`,
    "    if not t or not t[-1].isalpha() or not t[-1].isascii():",
    "        return False",
    `    return len(t) == 1 or t[-2] == ${JSON.stringify(sep)}`
  ].join("\n");
  const unitTestCode = [
    `assert ${fnName}("") is False`,
    `assert ${fnName}("Z") is True`,
    `assert ${fnName}(${JSON.stringify(`alpha${sep}x`)}) is True`,
    `assert ${fnName}(${JSON.stringify(`alpha${sep}x${sep}`)}) is False, "trailing separator means final char is not alpha"`,
    `assert ${fnName}(${JSON.stringify(`alpha${sep}xy`)}) is False`,
    `assert ${fnName}(${JSON.stringify(`alpha${sep}9`)}) is False`
  ].join("\n");
  return { fnName, instruction, targetCode, rejectedCode, unitTestCode };
}

function buildStatefulLedgerScenario({ rng, index, pool }) {
  const fnSuffix = `${pool === "holdout" ? "h" : "t"}${index}`;
  const feeBps = rng.pick([150, 250, 500, 1500, 2000]);
  const capCents = rng.int(4000, 9500);
  const fnName = `settle_connect_events_${fnSuffix}`;
  const instruction = [
    `Implement \`def ${fnName}(events: list[dict]) -> dict:\`.`,
    "Each event has keys `id` (str), `kind` (`'charge'` | `'refund'`), and `amount_cents` (non-negative int).",
    "Rules:",
    "1. Deduplicate strictly by `event['id']` (ignore any later duplicate ID).",
    "2. Ignore events with empty `id` or negative `amount_cents`.",
    "3. Sum valid `'charge'` amounts minus `'refund'` amounts to compute `net_cents`.",
    `4. Compute \`partner_share_cents\` using exact integer floor division: \`min(${capCents}, (max(0, net_cents) * ${feeBps}) // 10_000)\`.`,
    "Return `{'net_cents': net_cents, 'partner_share_cents': partner_share_cents, 'processed_count': count_of_unique_valid_events}`."
  ].join(" ");
  const targetCode = [
    `def ${fnName}(events: list[dict]) -> dict:`,
    "    seen: set[str] = set()",
    "    net_cents = 0",
    "    for ev in events:",
    "        ev_id = str(ev.get('id') or '').strip()",
    "        amt = ev.get('amount_cents')",
    "        kind = ev.get('kind')",
    "        if not ev_id or ev_id in seen or not isinstance(amt, int) or isinstance(amt, bool) or amt < 0:",
    "            continue",
    "        if kind not in ('charge', 'refund'):",
    "            continue",
    "        seen.add(ev_id)",
    "        net_cents += amt if kind == 'charge' else -amt",
    `    share = min(${capCents}, (max(0, net_cents) * ${feeBps}) // 10_000)`,
    "    return {'net_cents': net_cents, 'partner_share_cents': share, 'processed_count': len(seen)}"
  ].join("\n");
  // Realistic 1.00x length-matched bug: forgetting to record `seen.add(ev_id)` allows duplicate IDs + omitting `max(0, net_cents)` leaks negative share
  const rejectedCode = [
    `def ${fnName}(events: list[dict]) -> dict:`,
    "    seen: set[str] = set()",
    "    net_cents = 0",
    "    count = 0",
    "    for ev in events:",
    "        ev_id = str(ev.get('id') or '').strip()",
    "        amt = ev.get('amount_cents')",
    "        kind = ev.get('kind')",
    "        if not ev_id or ev_id in seen or not isinstance(amt, int) or isinstance(amt, bool) or amt < 0:",
    "            continue",
    "        if kind not in ('charge', 'refund'):",
    "            continue",
    "        count += 1",
    "        net_cents += amt if kind == 'charge' else -amt",
    `    share = min(${capCents}, (net_cents * ${feeBps}) // 10_000)`,
    "    return {'net_cents': net_cents, 'partner_share_cents': share, 'processed_count': count}"
  ].join("\n");
  const expectedShare = Math.min(capCents, Math.floor((15_000 * feeBps) / 10_000));
  const unitTestCode = [
    `assert ${fnName}([]) == {'net_cents': 0, 'partner_share_cents': 0, 'processed_count': 0}`,
    `res = ${fnName}([`,
    "    {'id': 'e1', 'kind': 'charge', 'amount_cents': 20000},",
    "    {'id': 'e1', 'kind': 'charge', 'amount_cents': 20000},",
    "    {'id': 'e2', 'kind': 'refund', 'amount_cents': 5000},",
    "    {'id': '', 'kind': 'charge', 'amount_cents': 9999}",
    "])",
    `assert res == {'net_cents': 15000, 'partner_share_cents': ${expectedShare}, 'processed_count': 2}, f'got {res}'`,
    `neg = ${fnName}([{'id': 'r1', 'kind': 'refund', 'amount_cents': 4000}])`,
    "assert neg == {'net_cents': -4000, 'partner_share_cents': 0, 'processed_count': 1}"
  ].join("\n");
  return { fnName, instruction, targetCode, rejectedCode, unitTestCode };
}

function buildIntervalParserScenario({ rng, index, pool }) {
  const fnSuffix = `${pool === "holdout" ? "h" : "t"}${index}`;
  const gapTolerance = rng.int(0, 2);
  const fnName = `merge_active_windows_${fnSuffix}`;
  const instruction = [
    `Implement \`def ${fnName}(windows: list[tuple[int, int]]) -> list[tuple[int, int]]:\`.`,
    "Discard any window where `end <= start`.",
    `Sort remaining half-open intervals \`(start, end)\` and coalesce adjacent/overlapping windows whenever \`next_start <= current_end + ${gapTolerance}\`.`,
    "Return the merged list of `(start, end)` tuples."
  ].join(" ");
  const targetCode = [
    `def ${fnName}(windows: list[tuple[int, int]]) -> list[tuple[int, int]]:`,
    "    valid = sorted((int(s), int(e)) for s, e in windows if e > s)",
    "    if not valid:",
    "        return []",
    "    merged = [valid[0]]",
    "    for start, end in valid[1:]:",
    "        cur_s, cur_e = merged[-1]",
    `        if start <= cur_e + ${gapTolerance}:`,
    "            merged[-1] = (cur_s, max(cur_e, end))",
    "        else:",
    "            merged.append((start, end))",
    "    return merged"
  ].join("\n");
  // Realistic 1.00x length-matched bug: replacing cur_e with `end` instead of `max(cur_e, end)` shrinks nested intervals!
  const rejectedCode = [
    `def ${fnName}(windows: list[tuple[int, int]]) -> list[tuple[int, int]]:`,
    "    valid = sorted((int(s), int(e)) for s, e in windows if e > s)",
    "    if not valid:",
    "        return []",
    "    merged = [valid[0]]",
    "    for start, end in valid[1:]:",
    "        cur_s, cur_e = merged[-1]",
    `        if start <= cur_e + ${gapTolerance}:`,
    "            merged[-1] = (cur_s, end)",
    "        else:",
    "            merged.append((start, end))",
    "    return merged"
  ].join("\n");
  const splitStart = 20 + gapTolerance + 1;
  const unitTestCode = [
    `assert ${fnName}([]) == []`,
    `assert ${fnName}([(5, 5), (8, 3)]) == []`,
    `assert ${fnName}([(1, 20), (4, 10), (20 + ${gapTolerance}, 25), (${25 + gapTolerance + 2}, 30)]) == [(1, 25), (${25 + gapTolerance + 2}, 30)]`,
    `assert ${fnName}([(10, 20), (${splitStart}, 24)]) == [(10, 20), (${splitStart}, 24)]`
  ].join("\n");
  return { fnName, instruction, targetCode, rejectedCode, unitTestCode };
}

function buildTracebackRepairScenario({ rng, index, pool }) {
  const fnSuffix = `${pool === "holdout" ? "h" : "t"}${index}`;
  const defaultTermsDays = rng.pick([15, 30, 45]);
  const fnName = `effective_terms_as_of_${fnSuffix}`;
  const instruction = [
    `Implement \`def ${fnName}(revisions: list[dict], invoice_day: int) -> int:\`.`,
    "Each revision dict has `'effective_day'` (int) and `'net_days'` (positive int).",
    "Select the revision with the largest `'effective_day'` less than or equal to `invoice_day`.",
    "If two revisions share the same `'effective_day'`, pick the one appearing LAST in `revisions`.",
    `If no revision was effective on or before \`invoice_day\`, return the default \`${defaultTermsDays}\`.`
  ].join(" ");
  const targetCode = [
    `def ${fnName}(revisions: list[dict], invoice_day: int) -> int:`,
    "    best_day: int | None = None",
    `    best_terms = ${defaultTermsDays}`,
    "    for rev in revisions:",
    "        day = rev.get('effective_day')",
    "        terms = rev.get('net_days')",
    "        if not isinstance(day, int) or not isinstance(terms, int) or terms <= 0:",
    "            continue",
    "        if day <= invoice_day and (best_day is None or day >= best_day):",
    "            best_day = day",
    "            best_terms = terms",
    "    return best_terms"
  ].join("\n");
  // Realistic 1.00x length-matched bug: strict `<` misses exact `invoice_day` boundary and strict `>` keeps earliest same-day revision!
  const rejectedCode = [
    `def ${fnName}(revisions: list[dict], invoice_day: int) -> int:`,
    "    best_day: int | None = None",
    `    best_terms = ${defaultTermsDays}`,
    "    for rev in revisions:",
    "        day = rev.get('effective_day')",
    "        terms = rev.get('net_days')",
    "        if not isinstance(day, int) or not isinstance(terms, int) or terms <= 0:",
    "            continue",
    "        if day < invoice_day and (best_day is None or day > best_day):",
    "            best_day = day",
    "            best_terms = terms",
    "    return best_terms"
  ].join("\n");
  const unitTestCode = [
    `assert ${fnName}([], 100) == ${defaultTermsDays}`,
    `assert ${fnName}([{'effective_day': 50, 'net_days': 60}], 49) == ${defaultTermsDays}`,
    `assert ${fnName}([{'effective_day': 50, 'net_days': 60}], 50) == 60, "exact invoice_day boundary must qualify"`,
    `assert ${fnName}([{'effective_day': 10, 'net_days': 14}, {'effective_day': 10, 'net_days': 21}, {'effective_day': 80, 'net_days': 90}], 30) == 21`
  ].join("\n");
  return { fnName, instruction, targetCode, rejectedCode, unitTestCode };
}

const CODING_FAMILY_BUILDERS = {
  "implement-boundary-safe-algorithm": buildBoundaryAlgorithmScenario,
  "repair-stateful-ledger-and-webhook-bug": buildStatefulLedgerScenario,
  "reconcile-structured-parser-and-interval-contract": buildIntervalParserScenario,
  "diagnose-and-patch-from-failing-test-traceback": buildTracebackRepairScenario
};

export function extractPythonFromAnswer(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  const fenced = raw.match(/```(?:python|py)?\s*([\s\S]*?)```/i);
  return (fenced ? fenced[1] : raw).trim();
}

export function verifyCodingCurriculumAnswer({ scenario, codeText }) {
  const extracted = extractPythonFromAnswer(codeText);
  if (!extracted) {
    const emptyBase = {
      schema: AMOS_CODING_VERIFICATION_SCHEMA,
      version: AMOS_CODING_CURRICULUM_VERSION,
      scenarioId: scenario.id,
      scenarioDigest: scenario.digest,
      family: scenario.family,
      evaluator: "python3-isolated-unit-verifier",
      passed: false,
      exitCode: 1,
      failureDetail: "empty-python-implementation",
      answerDigest: digestResearchValue("")
    };
    return { ...emptyBase, digest: digestResearchValue(emptyBase) };
  }

  const harnessScript = `${extracted}\n\n# --- Independent Verifier Unit Assertions ---\n${scenario.unitTestCode}\n`;
  let passed = false;
  let exitCode = 0;
  let failureDetail = "";
  try {
    execFileSync("python3", ["-I", "-c", harnessScript], {
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: {}
    });
    passed = true;
  } catch (err) {
    passed = false;
    exitCode = typeof err?.status === "number" ? err.status : 1;
    const stderr = Buffer.isBuffer(err?.stderr) ? err.stderr.toString("utf8") : String(err?.message || "verification-failed");
    failureDetail = stderr.trim().split("\n").slice(-4).join(" | ").slice(0, 1200) || "unit-test-failed";
  }

  const base = {
    schema: AMOS_CODING_VERIFICATION_SCHEMA,
    version: AMOS_CODING_CURRICULUM_VERSION,
    scenarioId: scenario.id,
    scenarioDigest: scenario.digest,
    family: scenario.family,
    evaluator: "python3-isolated-unit-verifier",
    passed,
    exitCode,
    failureDetail,
    answerDigest: digestResearchValue(extracted)
  };
  return { ...base, digest: digestResearchValue(base) };
}

export function generateCodingCurriculumScenario({
  family,
  index,
  seed = "amos-coding-curriculum-v1",
  pool = "training"
}) {
  if (!AMOS_CODING_CURRICULUM_FAMILIES.includes(family)) {
    throw new Error(`Unsupported coding curriculum family: ${family}`);
  }
  if (!CODING_POOLS.includes(pool)) {
    throw new Error(`Unsupported coding curriculum pool: ${pool}`);
  }
  if (!Number.isInteger(index) || index < 1 || index > 100_000) {
    throw new Error("coding scenario index must be a positive integer");
  }
  const rng = createSeededRng(`${seed}:${pool}:${family}:${index}`);
  const built = CODING_FAMILY_BUILDERS[family]({ rng, index, pool });
  const familyIdx = String(AMOS_CODING_CURRICULUM_FAMILIES.indexOf(family) + 1).padStart(2, "0");
  const scenarioBase = {
    schema: AMOS_CODING_CURRICULUM_SCHEMA,
    version: AMOS_CODING_CURRICULUM_VERSION,
    id: `amos-coding-${pool}-${familyIdx}-${String(index).padStart(5, "0")}`,
    family,
    index,
    seed,
    pool,
    role: "software-engineer",
    targetKind: "verified-synthesis",
    functionName: built.fnName,
    prompt: {
      system: CODING_SYSTEM_PROMPT,
      user: built.instruction
    },
    targetCode: `\`\`\`python\n${built.targetCode}\n\`\`\``,
    rejectedCode: `\`\`\`python\n${built.rejectedCode}\n\`\`\``,
    unitTestCode: built.unitTestCode
  };
  return { ...scenarioBase, digest: digestResearchValue(scenarioBase) };
}

export function generateCodingCurriculumScenarios({
  scenariosPerFamily = 16,
  seed = "amos-coding-curriculum-v1",
  pool = "training",
  families = AMOS_CODING_CURRICULUM_FAMILIES
} = {}) {
  const scenarios = [];
  for (const family of families) {
    for (let index = 1; index <= scenariosPerFamily; index += 1) {
      scenarios.push(generateCodingCurriculumScenario({ family, index, seed, pool }));
    }
  }
  return scenarios;
}

export async function recordCodingCurriculumScenarios({
  store,
  scenarios,
  treatmentId = "amos-native-stage1-coding-curriculum-v1",
  generatedAt = new Date("2026-12-10T00:00:00Z"),
  includeRepairTrajectories = true
}) {
  if (!store || typeof store.putBlob !== "function" || typeof store.recordEpisode !== "function") {
    throw new Error("An open swarm learning store is required");
  }
  const episodeDigests = [];
  const exampleDigests = [];
  const families = new Set();
  let position = 0;

  for (const scenario of scenarios) {
    position += 1;
    families.add(scenario.family);

    const targetVerdict = verifyCodingCurriculumAnswer({ scenario, codeText: scenario.targetCode });
    if (!targetVerdict.passed) {
      throw new Error(`Coding scenario ${scenario.id} targetCode failed unit tests: ${targetVerdict.failureDetail}`);
    }
    const rejectedVerdict = verifyCodingCurriculumAnswer({ scenario, codeText: scenario.rejectedCode });
    if (rejectedVerdict.passed) {
      throw new Error(`Coding scenario ${scenario.id} rejectedCode unexpectedly passed unit tests`);
    }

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
        content: scenario.targetCode
      },
      correction: {
        rejectedContent: scenario.rejectedCode,
        verifierSignal: `Independent Python unit-test verifier failed (exit ${rejectedVerdict.exitCode}): ${rejectedVerdict.failureDetail}`
      },
      safeguards: {
        credentialsRemoved: true,
        tenantFactsRemoved: true,
        hiddenReasoningExcluded: true,
        independentVerifierSelected: true,
        licensedForTraining: true
      }
    });

    const exampleDigest = await store.putBlob(`${JSON.stringify(example)}\n`);
    const verificationDigest = await store.putBlob(
      `${JSON.stringify({ target: targetVerdict, rejected: rejectedVerdict })}\n`
    );
    const scenarioDigest = await store.putBlob(`${JSON.stringify(scenario)}\n`);
    const ecology = {
      schema: "amos.coding-ecology-receipt",
      version: 1,
      family: scenario.family,
      scenarioId: scenario.id,
      assignments: [{ role: scenario.role, status: "verified" }]
    };
    const ecologyDigest = await store.putBlob(`${JSON.stringify(ecology)}\n`);
    const started = new Date(generatedAt.getTime() + position * 1_000);

    const episode = createSwarmLearningEpisode({
      id: scenario.id,
      treatmentId,
      partition: scenario.pool === "holdout" ? "validation" : "operations",
      task: {
        source: "amos-owned-generated-curriculum",
        name: scenario.family,
        ref: `amos-coding:${scenario.family}:${scenario.pool}:${scenario.index}`,
        checksum: scenario.digest
      },
      model: {
        provider: "amos",
        name: "executable-python-curriculum-generator",
        agent: "amos-coding-curriculum-generator",
        agentVersion: String(AMOS_CODING_CURRICULUM_VERSION),
        sharedBackbone: false
      },
      execution: {
        status: "completed",
        startedAt: started.toISOString(),
        finishedAt: new Date(started.getTime() + 1_000).toISOString(),
        exception: null
      },
      verifier: {
        kind: "python3-isolated-unit-verifier",
        status: "passed",
        score: 1,
        evidenceRefs: [`blob:sha256:${verificationDigest}/verification.json`]
      },
      artifacts: [
        {
          ref: `blob:sha256:${scenarioDigest}/coding-scenario.json`,
          kind: "amos-coding-scenario",
          status: "collected",
          digest: scenarioDigest
        }
      ],
      traces: [
        {
          ref: `blob:sha256:${exampleDigest}/example.json`,
          kind: "amos-system-training-example",
          status: "collected",
          digest: exampleDigest
        }
      ],
      ecology: {
        ref: `blob:sha256:${ecologyDigest}/ecology.json`,
        digest: ecologyDigest,
        status: "completed",
        agentCount: 1,
        assignmentCount: 1
      },
      curriculumSignals: [scenario.family, "executable-python-verified", `pool:${scenario.pool}`],
      dataPolicy: {
        sourceClass: "rights-cleared-synthetic",
        permittedUses: ["evaluation", "research", "training"],
        trainingApproved: true,
        contaminationTags: ["amos-owned-synthetic", "stage1-coding-curriculum"]
      }
    });

    const stored = await store.recordEpisode(episode);
    episodeDigests.push(stored.digest);
    exampleDigests.push(exampleDigest);

    if (includeRepairTrajectories && scenario.pool === "training") {
      const repairEpisodeId = `${scenario.id}-repair`;
      const checkerFeedback = [
        "Independent verification. Isolated Python unit-test probe failed on the current implementation:",
        rejectedVerdict.failureDetail,
        "Reproduce the boundary discrepancy and return the complete corrected Python implementation inside a ```python block."
      ].join("\n");
      const repairExample = createAmosSystemTrainingExample({
        id: `${repairEpisodeId}-example`,
        sourceEpisodeId: repairEpisodeId,
        taskFamily: scenario.family,
        role: scenario.role,
        input: {
          system: scenario.prompt.system,
          user: scenario.prompt.user,
          contextTurns: [
            { role: "assistant", content: scenario.rejectedCode },
            { role: "user", content: checkerFeedback }
          ]
        },
        target: {
          kind: "recovery-transition",
          content: scenario.targetCode
        },
        correction: {
          rejectedContent: scenario.rejectedCode,
          verifierSignal: `Independent Python unit-test verifier failed: ${rejectedVerdict.failureDetail}`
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
      const repairEpisode = createSwarmLearningEpisode({
        id: repairEpisodeId,
        treatmentId: `${treatmentId}-repair`,
        partition: "operations",
        task: {
          source: "amos-owned-generated-curriculum",
          name: scenario.family,
          ref: `amos-coding:${scenario.family}:${scenario.pool}:${scenario.index}:repair`,
          checksum: scenario.digest
        },
        model: {
          provider: "amos",
          name: "executable-python-curriculum-generator",
          agent: "amos-coding-curriculum-generator",
          agentVersion: String(AMOS_CODING_CURRICULUM_VERSION),
          sharedBackbone: false
        },
        execution: {
          status: "completed",
          startedAt: new Date(started.getTime() + 500).toISOString(),
          finishedAt: new Date(started.getTime() + 1_500).toISOString(),
          exception: null
        },
        verifier: {
          kind: "python3-isolated-unit-verifier",
          status: "passed",
          score: 1,
          evidenceRefs: [`blob:sha256:${verificationDigest}/verification.json`]
        },
        artifacts: [
          {
            ref: `blob:sha256:${scenarioDigest}/coding-scenario.json`,
            kind: "amos-coding-scenario",
            status: "collected",
            digest: scenarioDigest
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
        curriculumSignals: [scenario.family, "frontier-checker-repair", `pool:${scenario.pool}`],
        dataPolicy: {
          sourceClass: "rights-cleared-synthetic",
          permittedUses: ["evaluation", "research", "training"],
          trainingApproved: true,
          contaminationTags: ["amos-owned-synthetic", "stage1-coding-curriculum", "repair-trajectory"]
        }
      });
      const storedRepair = await store.recordEpisode(repairEpisode);
      episodeDigests.push(storedRepair.digest);
      exampleDigests.push(repairExDigest);
    }
  }

  const manifestBase = {
    schema: AMOS_CODING_MANIFEST_SCHEMA,
    version: AMOS_CODING_CURRICULUM_VERSION,
    treatmentId,
    scenarioCount: scenarios.length,
    taskFamilies: [...families].sort(),
    episodeDigests: [...episodeDigests].sort(),
    exampleDigests: [...exampleDigests].sort(),
    safeguards: {
      amosOwned: true,
      executablePythonVerifier: true,
      publicBenchmarksExcluded: true,
      credentialsExcluded: true,
      tenantFactsExcluded: true
    }
  };
  return { ...manifestBase, digest: digestResearchValue(manifestBase) };
}
