// src/lib/plugin/liveCheck.js
// Pure helpers for the after-apply live check (no imports, so node can test them
// directly): fetch the public page, read <title> and the meta description, and
// compare them with the text that was applied. Normalising matches the
// /api/plugin/changes norm(): tags dropped, entities decoded, whitespace collapsed.

const NAMED = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'", nbsp: " ", ndash: "\u2013", mdash: "\u2014", hellip: "\u2026",
  lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201C", rdquo: "\u201D", laquo: "\u00AB", raquo: "\u00BB", copy: "\u00A9", reg: "\u00AE", trade: "\u2122", middot: "\u00B7", bull: "\u2022" };

export function decodeEntities(v) {
  return String(v ?? "").replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : m; } catch { return m; }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

// Typographic quotes and dashes that WordPress (wptexturize) may swap in are
// folded to plain ones, so a texturized title still counts as the same text.
const FOLD = { "\u2018": "'", "\u2019": "'", "\u201C": '"', "\u201D": '"', "\u2013": "-", "\u2014": "-", "\u00A0": " " };
export function normText(v) {
  return decodeEntities(String(v ?? "").replace(/<[a-z\/!][^>]*>/gi, ""))
    .replace(/[\u2018\u2019\u201C\u201D\u2013\u2014\u00A0]/g, (c) => FOLD[c])
    .replace(/\s+/g, " ").trim();
}

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? (m[2] ?? m[3] ?? m[4] ?? "") : null;
}

// The first <title> outside <svg>, and the first <meta name="description">, plus how many
// of each the page prints (plan M18: a second SEO plugin or a theme printing the same tag
// shows as a count above 1).
export function readHead(html) {
  const src = String(html || "").replace(/<svg[\s\S]*?<\/svg>/gi, "").replace(/<!--[\s\S]*?-->/g, "");
  const titles = src.match(/<title[^>]*>[\s\S]*?<\/title>/gi) || [];
  const t = src.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  let description = null;
  let descriptions = 0;
  let robots = 0;
  for (const tag of src.match(/<meta\b[^>]*>/gi) || []) {
    const name = String(attr(tag, "name") || "").toLowerCase();
    if (name === "description") {
      descriptions++;
      if (description == null) description = attr(tag, "content");
    } else if (name === "robots") robots++;
  }
  const canonical = (src.match(/<link\b[^>]*>/gi) || []).filter((tag) => String(attr(tag, "rel") || "").toLowerCase().split(/\s+/).includes("canonical")).length;
  return {
    title: t ? normText(t[1]) : null,
    description: description == null ? null : normText(description),
    counts: { title: titles.length, description: descriptions, canonical, robots },
  };
}

// The duplicate tags on the page: [{ tag, count }] for every head tag printed more than once.
export function duplicateTags(head) {
  const c = head?.counts || {};
  return ["title", "description", "canonical", "robots"].filter((k) => (c[k] || 0) > 1).map((k) => ({ tag: k, count: c[k] }));
}

// The crawl rules the engine runs on the served title and description (QA G06): the same
// thresholds as engine/rules/v1.yaml crawl.thresholds (title_min, title_max, meta_min,
// meta_max) and families.meta_rules.thresholds.keyword_first_max_offset. The engine test
// tests/test_live_check_parity.py fails when the two drift apart.
export const META_RULES = { title_min: 50, title_max: 60, meta_min: 120, meta_max: 160, keyword_first_max_offset: 3 };
// Same normalising as the engine's meta_rules family (families/_textutil.norm_text).
const ruleNorm = (v) => String(v ?? "").toLowerCase().replace(/[^0-9a-z]+/g, " ").trim();

// The rules the served text fails: [{ rule, note }]. A title template that adds the site
// name can make an applied 58 character title 72 characters on the page, so the next
// crawl would raise the length rule again: this says so right after the apply.
export function ruleIssues({ field, text, keyword = null }) {
  if (text == null) return [];
  const v = normText(text);
  const title = field === "seo_title";
  const [lo, hi] = title ? [META_RULES.title_min, META_RULES.title_max] : [META_RULES.meta_min, META_RULES.meta_max];
  const what = title ? "title" : "meta description";
  const out = [];
  if (v.length > hi) out.push({ rule: title ? "title.too_long" : "meta.too_long", note: `The page shows a ${what} of ${v.length} characters, over ${hi}.` });
  if (v.length < lo) out.push({ rule: title ? "title.too_short" : "meta.too_short", note: `The page shows a ${what} of ${v.length} characters, under ${lo}.` });
  if (title && keyword && ruleNorm(keyword)) {
    const pos = ruleNorm(v).indexOf(ruleNorm(keyword));
    if (pos < 0 || pos > META_RULES.keyword_first_max_offset) {
      out.push({ rule: "meta_rules.keyword_first", note: pos < 0 ? `The page title does not use "${keyword}".` : `The page title uses "${keyword}" only after ${pos} characters.` });
    }
  }
  return out;
}

// status: "live" (the applied text is served), "old_still_served" (the text from
// before the change is still served, usually a page cache), "different" (neither:
// for example a theme or SEO plugin template rewrites it), "fetch_failed".
// rule_issues: the crawl rules the served text fails (see ruleIssues); passes_rules is
// false when there is any, null when the page serves no text for the field.
export function classify({ field, expected, previous, head, keyword = null }) {
  const seen = field === "seo_title" ? head?.title ?? null : head?.description ?? null;
  const exp = normText(expected), prev = normText(previous), got = seen == null ? "" : normText(seen);
  const issues = ruleIssues({ field, text: seen, keyword });
  // The changed field printed twice (another SEO plugin or the theme): the page fails.
  const tag = field === "seo_title" ? "title" : "description";
  const count = head?.counts ? head.counts[tag] || 0 : null;
  if (count > 1) issues.push({ rule: "head.duplicate_tag", note: `The page prints ${count} ${tag === "title" ? "title tags" : "meta descriptions"}. Only one should be printed.` });
  const rules = { rule_issues: issues, passes_rules: seen == null ? null : issues.length === 0, tag_count: count, duplicate_tags: duplicateTags(head) };
  // A title template may add the site name around the SEO title, so containing it counts.
  const has = (x) => (field === "seo_title" ? got === x || (x.length >= 8 && got.includes(x)) : got === x);
  if (has(exp)) return { status: "live", seen_value: seen, ...rules };
  if (prev && has(prev)) return { status: "old_still_served", seen_value: seen, ...rules };
  return { status: "different", seen_value: seen, ...rules };
}

export const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Only pages of the website itself are fetched (the URL comes from the plugin).
export function sameSite(url, host) {
  try {
    const u = new URL(String(url));
    if (!/^https?:$/.test(u.protocol)) return false;
    const h = u.hostname.toLowerCase().replace(/^www\./, ""), s = String(host || "").toLowerCase().replace(/^www\./, "");
    return !!s && h === s;
  } catch { return false; }
}

export function bustUrl(url, now = Date.now()) {
  const u = new URL(String(url));
  u.searchParams.set("dfve_live_check", String(now));
  return u.toString();
}

const MAX_PAGE_BYTES = 3_000_000;

// Reads at most max bytes of the body (a huge page is cut, never buffered whole).
async function readCapped(r, max = MAX_PAGE_BYTES) {
  const reader = r.body?.getReader?.();
  if (!reader) return String(await r.text()).slice(0, max);
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
    if (size >= max) { try { await reader.cancel(); } catch {} break; }
  }
  return Buffer.concat(parts.map((p) => Buffer.from(p))).subarray(0, max).toString("utf8");
}

// One free fetch of the public page: 15 s timeout overall, a cache busting query
// parameter, a normal browser user agent, at most 3 MB read. Redirects are
// followed by hand (at most 4) and only on the same website; assertHost (the
// caller passes assertPublicHost) refuses hosts that resolve to private addresses.
export async function fetchLivePage(url, { fetchImpl = fetch, timeoutMs = 15000, now = Date.now(), host = null, assertHost = null } = {}) {
  const site = host || (() => { try { return new URL(String(url)).hostname; } catch { return ""; } })();
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    let cur = bustUrl(url, now);
    for (let hop = 0; hop < 5; hop++) {
      if (!sameSite(cur, site)) return { ok: false, error: "The page redirected to another website." };
      if (assertHost) await assertHost(new URL(cur).host);
      const r = await fetchImpl(cur, {
        redirect: "manual", signal,
        headers: { "user-agent": BROWSER_UA, accept: "text/html,application/xhtml+xml", "cache-control": "no-cache", pragma: "no-cache" },
      });
      const loc = r.status >= 300 && r.status < 400 ? r.headers?.get?.("location") : null;
      if (loc) { cur = new URL(loc, cur).toString(); continue; }
      if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
      const html = await readCapped(r);
      const fin = new URL(cur); fin.searchParams.delete("dfve_live_check");
      return { ok: true, html, final_url: fin.toString() };
    }
    return { ok: false, error: "too many redirects" };
  } catch (e) {
    return { ok: false, error: e?.name === "TimeoutError" || e?.name === "AbortError" ? "timed out after 15 s" : String(e?.message || e).slice(0, 160) };
  }
}

// The whole check for one change: { status, seen_value, error, final_url }.
export async function checkChangeLive(change, host, opts = {}) {
  if (!sameSite(change.url, host)) return { status: "fetch_failed", seen_value: null, error: "The page address is not on this website." };
  const page = await fetchLivePage(change.url, { ...opts, host });
  if (!page.ok) return { status: "fetch_failed", seen_value: null, error: page.error };
  return { ...classify({ field: change.field, expected: change.after, previous: change.before, head: readHead(page.html), keyword: change.keyword || null }), error: null, final_url: page.final_url };
}

// Checks: right away, then +10 min, then +1 h after the change was received.
export const LIVE_CHECK_OFFSETS_MS = [0, 10 * 60 * 1000, 60 * 60 * 1000];

// Search Console URL Inspection link for one page (where "Request indexing" is).
export function inspectLink(property, url) {
  if (!url) return null;
  const q = property ? `resource_id=${encodeURIComponent(property)}&` : "";
  return `https://search.google.com/search-console/inspect?${q}id=${encodeURIComponent(url)}`;
}
