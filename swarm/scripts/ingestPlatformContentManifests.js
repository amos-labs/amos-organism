#!/usr/bin/env node
import { resolve } from "node:path";
import {
  createPlatformHttpContentFetcher,
  ingestPlatformManifestsToStore,
  loadPlatformEventsFile
} from "../src/platformContentBridge.js";
import { openSwarmLearningStore } from "../src/swarmLearningStore.js";

const args = process.argv.slice(2);
const eventsPath = resolve(required("--events"));
const storePath = resolve(option("--store") || ".amos-agent/research/swarm-learning");
const platformUrl = option("--platform-url") || process.env.AMOS_PLATFORM_URL;
const adminKey =
  option("--admin-key")
  || option("--admin-token")
  || process.env.AMOS_ADMIN_API_KEY
  || process.env.AMOS__ADMIN__API_KEY
  || process.env.AMOS_PLATFORM_ADMIN_TOKEN;
const allowedTenantsRaw = option("--tenants") || process.env.AMOS_LEARNING_ALLOWED_TENANTS || "";
const modelName = option("--model") || process.env.AMOS_QWEN_SERVED_MODEL || "qwen4-35b-a3b-q6-128k";

const allowedTenantIds = allowedTenantsRaw
  ? allowedTenantsRaw.split(",").map((s) => s.trim()).filter(Boolean)
  : null;

const events = await loadPlatformEventsFile(eventsPath);
const store = await openSwarmLearningStore(storePath);
if (events.manifests.size === 0) {
  console.log(JSON.stringify({ scannedManifests: 0, ingestedEpisodes: 0, ingestedExamples: 0, skipped: [] }, null, 2));
  process.exit(0);
}
const fetchContent = createPlatformHttpContentFetcher({
  baseUrl: platformUrl,
  adminKey
});

const summary = await ingestPlatformManifestsToStore({
  events,
  store,
  fetchContent,
  allowedTenantIds,
  modelName
});
console.log(JSON.stringify(summary, null, 2));

function option(name) {
  const index = args.indexOf(name);
  if (index === -1) return "";
  return args[index + 1] || "";
}
function required(name) {
  const val = option(name);
  if (!val) {
    console.error(`Missing required flag ${name}`);
    process.exit(2);
  }
  return val;
}
