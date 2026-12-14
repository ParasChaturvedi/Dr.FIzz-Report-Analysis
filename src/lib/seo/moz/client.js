// src/lib/seo/moz/client.js
// ─────────────────────────────────────────────────────────────────────────────
// MOZ LINKS API v2 client — 1st-priority source for Domain Authority, backlinks,
// and referring domains (the data we were waiting on DataForSEO backlinks for).
//
// Returns the EXACT shape the rest of the app already expects from DataForSEO
// (backlinksSummary + backlinkDomains + externalTotal + totalDomains), so it is a
// drop-in. When Moz answers, the caller SKIPS the DataForSEO backlinks calls →
// saves DataForSEO credits. Any failure returns null → caller falls back to
// DataForSEO. Nothing else (keywords/SERP/GMB/site-audit) is affected.
//
// Auth: MOZ_API_KEY is the base64 of "AccessID:Secret" → used directly as the
// HTTP Basic token (Authorization: Basic <MOZ_API_KEY>).
// Docs: https://moz.com/products/api  (endpoints under https://lsapi.seomoz.com/v2)
// ─────────────────────────────────────────────────────────────────────────────

import { recordUnits } from "../../cost/providers.js";
import { getOrFetch } from "../../cache/mongo";

const MOZ_BASE = "https://lsapi.seomoz.com/v2";
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function mozAuthHeader() {
  const key = String(process.env.MOZ_API_KEY || "").trim();
  if (!key) return null;
  // The key is already base64(AccessID:Secret). If someone pasted the raw
  // "id:secret" instead, base64-encode it so both forms work.
  const isRawPair = key.includes(":") && !/^[A-Za-z0-9+/]+={0,2}$/.test(key);
  return `Basic ${isRawPair ? Buffer.from(key).toString("base64") : key}`;
}

export function mozConfigured() {
  return !!String(process.env.MOZ_API_KEY || "").trim();
}

async function mozPost(path, body, timeoutMs = 15000) {
  const auth = mozAuthHeader();
  if (!auth) throw new Error("MOZ_API_KEY not set");
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${MOZ_BASE}/${path}`, {
      method: "POST",
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const part = path === "url_metrics" ? "moz_url_metrics" : path === "linking_root_domains" ? "moz_linking_domains" : `moz_${path}`;
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      await recordUnits({ provider: "moz", part, endpoint: path, units: { rows: 0 }, ok: false, http_status: res.status, error: `moz_${res.status}` });
      throw new Error(`Moz ${path} ${res.status}: ${txt.slice(0, 180)}`);
    }
    const json = await res.json();
    // REF-06 (D8): Moz reports no cost per call; rows consumed (1 per url_metrics target, rows returned for
    // linking_root_domains) x the contract rate, "unknown (rate not set)" until the rate is set.
    const rows = path === "url_metrics" ? (body?.targets || []).length : Array.isArray(json?.results) ? json.results.length : 0;
    await recordUnits({ provider: "moz", part, endpoint: path, units: { rows, ...(body?.limit ? { limit: body.limit } : {}) }, http_status: res.status });
    return json;
  } finally { clearTimeout(t); }
}

const hostOf = (d) =>
  String(d || "").replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0].toLowerCase();

// Main: returns DataForSEO-shaped backlink/DA data, or null on any failure.
// opts.withList=false skips the per-domain list call (cheaper — for competitors
// where only DA + counts are shown, not the full referring-domains table).
async function _fetchMozMetricsLive(domain, { listLimit = 25, withList = true } = {}) {
  const host = hostOf(domain);
  if (!host || !mozConfigured()) return null;

  try {
    // 1) url_metrics → DA + aggregate backlink/referring-domain counts (1 row, cheap)
    const um = await mozPost("url_metrics", { targets: [host] });
    const m = (Array.isArray(um?.results) && um.results[0]) || null;
    if (!m) return null;

    // DA stays NULL when Moz doesn't return it — coercing to 0 would both show
    // "Domain Authority 0" for a real domain AND clobber a valid DataForSEO rank.
    const da = Number.isFinite(Number(m.domain_authority)) ? Number(m.domain_authority) : null;
    const backlinks = num(m.external_pages_to_root_domain ?? m.external_pages_to_subdomain);
    const referring_domains = num(m.external_root_domains_to_root_domain ?? m.root_domains_to_root_domain);
    const referring_pages = num(m.pages_to_root_domain ?? m.external_pages_to_root_domain ?? backlinks);
    const referring_pages_nofollow = num(
      m.nofollow_external_pages_to_root_domain ?? m.external_nofollow_pages_to_root_domain ?? m.nofollow_pages_to_root_domain
    );

    const backlinksSummary = {
      backlinks,
      referring_domains,
      referring_pages,
      referring_pages_nofollow,
      backlinks_spam_score: num(m.spam_score),
      rank: da,          // 0-100 → flows through the existing Domain-Rating chain
      domain_rank: da,
      ahrefs_rank: da,
      _source: "moz",
    };

    // 2) linking_root_domains → the referring-domains LIST (drop-in for backlinkDomains)
    let backlinkDomains = [];
    if (withList) {
      try {
        const lr = await mozPost("linking_root_domains", {
          target: host,
          target_scope: "root_domain",
          limit: Math.min(Number(listLimit) || 25, 50),
        });
        const rows = Array.isArray(lr?.results) ? lr.results : [];
        backlinkDomains = rows.map((r) => {
          const d = hostOf(r.root_domain || r.source || r.domain || r.subdomain || "");
          if (!d) return null;
          const pages = num(r.to_target?.pages ?? r.to_target);
          return {
            domain: d,
            backlinks: pages || 1,
            rank: num(r.domain_authority),
            referring_pages: pages,
            backlinks_spam_score: num(r.spam_score),
            first_seen: null,
            lost_date: null,
          };
        }).filter(Boolean);
      } catch (listErr) {
        console.warn("[Moz] linking_root_domains failed (using counts only):", listErr?.message);
      }
    }

    const externalTotal = backlinkDomains.reduce((s, d) => s + (Number(d.backlinks) || 0), 0) || backlinks;
    const totalDomains = referring_domains || backlinkDomains.length;

    return { backlinksSummary, backlinkDomains, externalTotal, totalDomains, domainAuthority: da, _source: "moz" };
  } catch (err) {
    console.warn("[Moz] metrics fetch failed — will fall back to DataForSEO:", err?.message);
    return null;
  }
}

// 30-DAY CACHED wrapper (MongoDB, via getOrFetch). Moz has NO other caching, so
// the main domain was re-hit on every report (Step-1 warmup + generate-analysis)
// and every repeat report. This dedupes it per (domain, withList, listLimit) for
// 30 days. Fail-safe: no DB → live; a Moz miss returns null and is NEVER cached,
// so the DataForSEO backlinks fallback still kicks in exactly as before.
export async function fetchMozMetrics(domain, opts = {}) {
  const host = hostOf(domain);
  if (!host || !mozConfigured()) return null;
  const { listLimit = 25, withList = true } = opts || {};
  const dataType = `moz:l${withList ? 1 : 0}:${Math.min(Number(listLimit) || 25, 50)}`;
  try {
    const { data } = await getOrFetch({
      domain: host,
      dataType,
      ttlDays: 30,
      source: "moz",
      fetchFn: () => _fetchMozMetricsLive(domain, opts),
    });
    return data;
  } catch {
    // Cache layer should never throw for a null return, but stay fail-safe.
    return _fetchMozMetricsLive(domain, opts);
  }
}
