// scripts/check-cost-indexes.mjs
// READ ONLY deploy check for the REF-06 cost ledger: lists the indexes of ve_cost_events and flags an index that
// would stop the ledger's retry de-duplication index from being made. The app (src/lib/cost/events.js) and the
// engine (engine/dfve/cost_events.py) both create { provider: 1, provider_request_id: 1 } as
//   name "uniq_provider_request", unique, partialFilterExpression { provider_request_id: { $type: "string" } }.
// An older index on the same keys (default name "provider_1_provider_request_id_1", or the same keys with other
// options) makes that createIndex fail (IndexOptionsConflict / IndexKeySpecsConflict), so double counted retries
// would not be refused. This script only reads (listIndexes); it never creates or drops an index. The fix, when
// flagged, is a deliberate manual step for the owner.
//
//   MONGODB_URI=... MONGODB_DB=drfizz node scripts/check-cost-indexes.mjs        (deploy step; prints no secret)
//   exit 0: no clash   exit 2: clash flagged   exit 1: could not read
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const COLLECTION = "ve_cost_events";
export const WANTED_NAME = "uniq_provider_request";
export const OLD_NAME = "provider_1_provider_request_id_1";
const sameKeys = (k) => k && Object.keys(k).length === 2 && k.provider === 1 && k.provider_request_id === 1;

// Pure: index list (as listIndexes returns it) -> { ok, flagged[], wanted_present, indexes[] }.
export function checkIndexes(list = []) {
  const flagged = [];
  let wanted = false;
  for (const ix of list) {
    if (!sameKeys(ix.key)) continue;
    const pfe = JSON.stringify(ix.partialFilterExpression || null);
    const right = ix.name === WANTED_NAME && ix.unique === true && pfe === JSON.stringify({ provider_request_id: { $type: "string" } });
    if (right) { wanted = true; continue; }
    flagged.push({ name: ix.name, unique: !!ix.unique, partialFilterExpression: ix.partialFilterExpression || null,
      reason: ix.name === OLD_NAME ? "old index on provider + provider_request_id (default name): blocks uniq_provider_request"
        : "index on provider + provider_request_id with other name or options: blocks uniq_provider_request" });
  }
  return { ok: flagged.length === 0, flagged, wanted_present: wanted, indexes: list.map((ix) => ({ name: ix.name, key: ix.key, unique: !!ix.unique })) };
}

function envUri() {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  const f = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env.local");
  if (!existsSync(f)) return null;
  const line = readFileSync(f, "utf8").split(/\r?\n/).find((l) => /^\s*MONGODB_URI\s*=/.test(l));
  return line ? line.replace(/^\s*MONGODB_URI\s*=\s*/, "").replace(/^["']|["']$/g, "").trim() : null;
}

async function main() {
  const uri = envUri();
  const dbName = process.env.MONGODB_DB || "drfizz";
  if (!uri) { console.log(JSON.stringify({ ok: false, error: "MONGODB_URI not set" })); return 1; }
  const { MongoClient } = await import("mongodb");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 15000, readPreference: "secondaryPreferred" });
  try {
    await client.connect();
    const db = client.db(dbName);
    const exists = (await db.listCollections({ name: COLLECTION }, { nameOnly: true }).toArray()).length > 0;
    if (!exists) { console.log(JSON.stringify({ ok: true, db: dbName, collection: COLLECTION, note: "collection does not exist yet: nothing to clash" })); return 0; }
    const r = checkIndexes(await db.collection(COLLECTION).listIndexes().toArray());
    console.log(JSON.stringify({ db: dbName, collection: COLLECTION, ...r }, null, 2));
    if (!r.ok) console.error(`FLAGGED: ${r.flagged.map((f) => f.name).join(", ")} on ${dbName}.${COLLECTION}. Do not deploy the ledger until the owner has dropped it by hand.`);
    return r.ok ? 0 : 2;
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: `could not read indexes: ${String(e?.codeName || e?.name || "error")}` }));
    return 1;
  } finally { try { await client.close(); } catch {} }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
