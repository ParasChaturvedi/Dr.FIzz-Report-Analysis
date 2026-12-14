// src/lib/cost/context.js
// Cost scope (REF-06): who and what a paid call belongs to. Set once per request or job with withCostScope;
// every paid call made inside it (awaits, Promise.all, nested calls) reads it with currentScope().
// AsyncLocalStorage carries the scope through async work in the same request. No "@/..." imports here.
//
// scope: { pull_id, product: "plugin"|"report", trigger, user_id, user_email, site_id, host,
//          report_id, refresh_id, job_id, refresh: bool, fresh_since: Date|null }
import { AsyncLocalStorage } from "node:async_hooks";

const als = globalThis.__dfCostScope || (globalThis.__dfCostScope = new AsyncLocalStorage());

export function withCostScope(scope, fn) {
  return als.run(scope ? { ...scope } : null, fn);
}

export function currentScope() {
  return als.getStore() || null;
}
