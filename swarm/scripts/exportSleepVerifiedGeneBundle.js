#!/usr/bin/env node
// Export host-verified sleep-cycle repair habits from a SwarmLearningStore as a
// canonical `amos.organism-trace-bundle` for `scripts/importTraceBundle.ts`.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { extractSleepVerifiedGeneBundle } from "../src/sleepGeneExtraction.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const idx = args.indexOf(name);
  return idx === -1 ? fallback : args[idx + 1] ?? fallback;
};

const storePath = option("--store");
const outputPath = option("--output");
if (!storePath || !outputPath) {
  console.error("usage: --store <swarm-store-dir> --output <trace-bundle.json> [--run-id <id>] [--min-repairs <n>]");
  process.exit(2);
}

const store = await openSwarmLearningStore(resolve(storePath));
const { bundle, qualifiedFamilies } = await extractSleepVerifiedGeneBundle({
  store,
  runId: option("--run-id", "sleep-verified-gene-harvest-v1"),
  minVerifiedRepairs: Number(option("--min-repairs", "3")),
  autoApproveVerifiedGenes: !args.includes("--no-auto-approve"),
});

const out = resolve(outputPath);
await mkdir(dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify(bundle, null, 2)}\n`, { mode: 0o600 });
console.log(JSON.stringify({
  output: out,
  qualifiedFamilies,
  entries: bundle.entries.length,
  approvals: bundle.approvals.length,
  families: bundle.source.familiesQualified,
}, null, 2));
