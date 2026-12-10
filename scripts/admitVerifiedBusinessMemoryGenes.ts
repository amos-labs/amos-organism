#!/usr/bin/env node
// Idempotently admit verified development-harvested Business Memory procedures
// into an organism event chain (`gene.admitted` + `gene.outcome-recorded`).
//
//   node scripts/admitVerifiedBusinessMemoryGenes.ts \
//     --events /var/lib/amos-research/organism/platform-events.jsonl \
//     --store swarm/benchmarks/business-memory-procedures-harvested-qwen-2026-09-04.json \
//     --store swarm/benchmarks/business-memory-procedures-harvested-opus-2026-09-04.json
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  admitVerifiedBusinessMemoryGenes,
  validateBusinessMemoryProcedureStore,
} from "../src/businessMemoryGeneAdmission.ts";
import { FileEventStore } from "../src/eventStore.ts";

const args = process.argv.slice(2);
const option = (name: string): string | null => {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1] ?? null;
};
const all = (name: string): string[] =>
  args.flatMap((value, index) => (value === name && args[index + 1] ? [args[index + 1]!] : []));

const eventsPath = option("--events");
const storePaths = all("--store");
if (!eventsPath || storePaths.length === 0) {
  console.error("usage: --events <jsonl> --store <harvested-procedure-store.json> [--store ...] [--all-variants]");
  process.exit(2);
}

const stores = storePaths.map((filePath) =>
  validateBusinessMemoryProcedureStore(JSON.parse(readFileSync(resolve(filePath), "utf8"))),
);
const eventStore = new FileEventStore(resolve(eventsPath));
const summary = admitVerifiedBusinessMemoryGenes({
  eventStore,
  stores,
  deduplicateByFamily: !args.includes("--all-variants"),
});

console.log(JSON.stringify({
  events: resolve(eventsPath),
  stores: storePaths.length,
  admittedGenes: summary.admittedGenes.map((g) => ({ id: g.id, name: g.name, digest: g.digest })),
  recordedOutcomes: summary.recordedOutcomes.length,
  skippedProcedures: summary.skippedProcedures,
  totalChainEvents: eventStore.events().length,
}, null, 2));
