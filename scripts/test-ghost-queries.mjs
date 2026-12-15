// node --test scripts/test-ghost-queries.mjs
// Ghost queries, app side (src/lib/plugin/ghostQueriesCore.js): the rows kept on the Search Console
// snapshot, the list states (honest empty states), item status and actions, the link change and plugin events.
import test from "node:test";
import assert from "node:assert/strict";
import { CONTENT_FIELDS, buildBody, contentGate } from "../src/lib/plugin/contentChangesCore.js";
import { GHOST_MIN_ROWS, buildGhostView, ghostActions, ghostEventSet, ghostRows, ghostState, ghostStatus, inspectUrl, linkChange } from "../src/lib/plugin/ghostQueriesCore.js";

const DASH = /[–—]/;
const U = "https://acme.test";
const rows = (n, pos = 25) => Array.from({ length: n }, (_, i) => ({ query: `q${i}`, page: `${U}/`, clicks: 0, impressions: 10, position: pos }));
const rec = (extra = {}) => ({
  _id: "65a1b2c3d4e5f60718293a4b", rule_id: "ghost_query.new_page", status: "proposed", priority: 1, query: "invoice template uk", url: `${U}/`,
  evidence: { metrics: { kind: "new_page", query: "invoice template uk", impressions: 420, clicks: 1, position: 27.4, picked_page: `${U}/`,
    mismatch_reason: "Title, H1 and URL do not mention 'invoice'.", cluster: [{ query: "invoice template uk", impressions: 420 }],
    proposed: { title: "Invoice template uk", slug: "invoice-template-uk", anchor: "invoice template uk" }, opportunity: 27.1, window_days: 90 } },
  ...extra,
});

test("ghostRows keeps rows of queries past position 10 with 5+ impressions, sorted, capped", () => {
  const raw = [
    { query: "a", page: `${U}/1`, clicks: 0, impressions: 30, position: 22.04 }, { query: "a", page: `${U}/2`, clicks: 0, impressions: 3, position: 40 },
    { query: "b", page: `${U}/1`, clicks: 5, impressions: 100, position: 3 }, { query: "c", page: `${U}/3`, clicks: 0, impressions: 4, position: 50 },
  ];
  const queries = [{ query: "a", impressions: 33, position: 23.7 }, { query: "b", impressions: 100, position: 3 }, { query: "c", impressions: 4, position: 50 }];
  const out = ghostRows(raw, queries, { window_days: 90, country: { code: "gbr" } });
  assert.deepEqual(out.ghost_rows.map((r) => [r.query, r.page]), [["a", `${U}/1`], ["a", `${U}/2`]]);
  assert.equal(out.ghost_rows[0].position, 22);
  assert.equal(out.ghost_meta.rows_total, 4);
  assert.equal(out.ghost_meta.cut_reason, null);
  const capped = ghostRows(raw, queries, { cap: 1 });
  assert.equal(capped.ghost_rows.length, 1);
  assert.match(capped.ghost_meta.cut_reason, /Kept the 1 rows/);
});

test("states: not connected, needs pull, too little data, ok", () => {
  assert.equal(ghostState({ property: null, snapshot: null }).state, "not_connected");
  assert.equal(ghostState({ property: "sc-domain:acme.test", snapshot: null }).state, "needs_pull");
  assert.equal(ghostState({ property: "x", snapshot: { top_queries: [] } }).state, "needs_pull");
  assert.equal(ghostState({ property: "x", snapshot: { ghost_rows: rows(GHOST_MIN_ROWS - 1) } }).state, "too_little_data");
  assert.equal(ghostState({ property: "x", snapshot: { ghost_rows: rows(GHOST_MIN_ROWS) } }).state, "ok");
  const v = buildGhostView({ recs: [rec()], snapshot: null, property: null });
  assert.equal(v.state, "not_connected");
  assert.deepEqual(v.items, []); // never sample rows
  const ok = buildGhostView({ recs: [], snapshot: { ghost_rows: rows(60), ghost_meta: { window_days: 90, country: { code: "gbr" } }, created_at: new Date("2026-12-14") }, property: "x" });
  assert.equal(ok.state, "ok");
  assert.match(ok.note, /No ghost queries found/);
  assert.equal(ok.country, "gbr");
  for (const s of [v.note, ok.note]) assert.ok(!DASH.test(s));
});

test("status and actions move with the page", () => {
  const r = rec();
  assert.equal(ghostStatus(r), "open");
  let a = ghostActions(r, { property: "sc-domain:acme.test" });
  assert.equal(a.draft.allowed, true);
  assert.equal(a.link.allowed, false);
  assert.match(a.link.reason, /Publish/);
  assert.equal(a.index.inspect_url, null);
  const drafted = rec({ ghost: { page: { post_id: 12, status: "draft", url: null } } });
  assert.equal(ghostStatus(drafted), "draft_created");
  assert.equal(ghostActions(drafted).draft.allowed, false);
  const live = rec({ ghost: { page: { post_id: 12, status: "publish", url: `${U}/invoice-template-uk/` } } });
  a = ghostActions(live, { property: "sc-domain:acme.test" });
  assert.equal(ghostStatus(live), "published");
  assert.equal(a.link.allowed, true);
  assert.equal(a.index.inspect_url, inspectUrl("sc-domain:acme.test", `${U}/invoice-template-uk/`));
  assert.match(a.index.inspect_url, /^https:\/\/search\.google\.com\/search-console\/inspect\?resource_id=sc-domain%3Aacme\.test&id=/);
  assert.match(a.index.reason, /no public API/);
  const exist = rec({ rule_id: "ghost_query.link_existing", evidence: { metrics: { ...rec().evidence.metrics, kind: "link_existing", best_page: `${U}/guide/` } } });
  assert.equal(ghostActions(exist).draft.allowed, false);
  assert.equal(ghostActions(exist).link.allowed, true);
  assert.equal(ghostStatus(rec({ status: "rejected" })), "dismissed");
  assert.equal(ghostActions(rec({ status: "resolved" })).link.allowed, false);
});

test("link change: anchor is the search, target the new page or the page that exists", () => {
  assert.equal(linkChange(rec()), null);
  const ch = linkChange(rec({ ghost: { page: { post_id: 12, status: "publish", url: `${U}/invoice-template-uk/` } } }));
  assert.deepEqual(ch.value, { anchor: "invoice template uk", url: `${U}/invoice-template-uk/`, rec_id: "65a1b2c3d4e5f60718293a4b" });
  assert.equal(ch.field, "internal_link");
  assert.equal(ch.url, `${U}/`);
  assert.match(ch.change_id, /^[A-Za-z0-9_-]{1,40}$/);
  const body = buildBody("preview", ch);
  assert.equal(body.field, "internal_link");
});

test("ghost_page content field: new post without a page, gated on plugin 0.9.0", () => {
  assert.equal(CONTENT_FIELDS.ghost_page.min_plugin, "0.9.0");
  const ch = { change_id: "gq18293a4bp", field: "ghost_page", value: { title: "Invoice template uk", slug: "invoice-template-uk", content_html: "<p>x</p>", excerpt: "", rec_id: "r" } };
  const body = buildBody("preview", ch);
  assert.equal(body.post_id, undefined);
  assert.equal(body.value.slug, "invoice-template-uk");
  const meta = (v) => ({ plugin_version: v, content_changes: { fields_version: 3, fields: ["internal_link", "ghost_page"], enabled: true } });
  assert.equal(contentGate(meta("0.8.0"), "ghost_page").ok, false);
  assert.equal(contentGate(meta("0.9.0"), "ghost_page").ok, true);
});

test("plugin events set page, publish starts measure, inspect is self reported", () => {
  const r = rec();
  const now = new Date("2026-12-15T10:00:00Z");
  assert.equal(ghostEventSet({ kind: "ghost_page_created" }, r, now), null);
  const c = ghostEventSet({ kind: "ghost_page_created", post_id: 12, url: `${U}/?p=12` }, r, now);
  assert.equal(c["ghost.page"].status, "draft");
  const p = ghostEventSet({ kind: "ghost_page_published", post_id: 12, url: `${U}/invoice-template-uk/` }, r, now);
  assert.equal(p["ghost.page.status"], "publish");
  assert.deepEqual(p["ghost.measure"].baseline, { position: 27.4, impressions: 420, clicks: 1, page: `${U}/`, window_days: 90 });
  assert.ok(ghostEventSet({ kind: "ghost_inspect_clicked" }, r, now)["ghost.inspect_clicked_at"]);
  assert.equal(ghostEventSet({ kind: "nope" }, r, now), null);
});

test("view items: sorted open first, client safe shape", () => {
  const v = buildGhostView({ recs: [rec({ _id: "a1", status: "rejected" }), rec(), { _id: "x", rule_id: "meta.title" }], snapshot: { ghost_rows: rows(60) }, property: "x" });
  assert.deepEqual(v.items.map((i) => i.status), ["open", "dismissed"]);
  const it = v.items[0];
  for (const k of ["rec_id", "kind", "status", "query", "impressions", "clicks", "position", "picked_page", "mismatch_reason", "best_page", "cluster", "proposed", "opportunity", "priority", "actions", "page", "measure"]) assert.ok(k in it, k);
  assert.equal(it.draft, null);
  assert.equal(JSON.stringify(v).includes("cost"), false);
});
