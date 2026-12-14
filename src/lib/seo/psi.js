// src/lib/seo/psi.js
import { getOrFetch } from "../cache/mongo";
import { recordFree } from "../cost/providers.js";

const PSI_API_KEY = process.env.PSI_API_KEY;

const psiHostOf = (u) =>
  String(u || "").replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0].toLowerCase();

if (!PSI_API_KEY) {
  console.warn("PSI_API_KEY is not set in .env.local");
}

/**
 * Low-level helper: call Google PageSpeed Insights for a single strategy
 * and return a normalized object including both Lighthouse (lab) and
 * CrUX (field) Core Web Vitals when available.
 *
 * @param {string} url - Full page URL, e.g. https://example.com
 * @param {"mobile"|"desktop"} strategy
 * @returns {Promise<{
 *   performanceScore: number | null,
 *   coreWebVitalsLab: {
 *     lcp: number | null,
 *     fcp: number | null,
 *     cls: number | null,
 *     tti: number | null,
 *     inp: number | null
 *   },
 *   coreWebVitalsField: {
 *     lcp: { value: number | null, category: string | null },
 *     inp: { value: number | null, category: string | null },
 *     cls: { value: number | null, category: string | null }
 *   },
 *   issueCounts: {
 *     critical: number,
 *     warning: number
 *   },
 *   raw: any
 * }>}
 */
async function _fetchPsiForStrategyLive(url, strategy = "mobile") {
  if (!url) throw new Error("fetchPsiForStrategy: url is required");

  const apiUrl =
    "https://www.googleapis.com/pagespeedonline/v5/runPagespeed" +
    `?url=${encodeURIComponent(url)}&strategy=${strategy}&key=${PSI_API_KEY}` +
    `&category=performance`;

  // PSI is flaky: rate limits (429), transient 500s, and occasional timeouts on
  // slow sites. Retry up to 3 times with backoff and a per-attempt timeout so a
  // single transient failure doesn't mark the whole stage as "Failed".
  const MAX_ATTEMPTS = 3;
  const PER_ATTEMPT_TIMEOUT = 75000; // 75s/attempt; route ceiling is 300s
  let lastErr = null;
  let data = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(apiUrl, {
        cache: "no-store",
        signal: AbortSignal.timeout(PER_ATTEMPT_TIMEOUT),
      });

      if (res.ok) {
        data = await res.json();
        // REF-06: PageSpeed Insights is free (key quota); a $0 event so the part shows in the pull.
        await recordFree({ provider: "google_psi", part: "psi", endpoint: `runPagespeed:${strategy}`, units: { calls: 1 }, http_status: res.status });
        break;
      }

      // Retry on rate-limit / server errors; fail fast on 4xx client errors
      const retryable = res.status === 429 || res.status >= 500;
      const text = await res.text().catch(() => String(res.status));
      lastErr = new Error(`PageSpeed Insights (${strategy}) failed: ${res.status} — ${text.slice(0, 200)}`);
      if (!retryable) throw lastErr;
    } catch (err) {
      lastErr = err;
      // AbortError (timeout) and network errors are retryable
    }

    if (attempt < MAX_ATTEMPTS) {
      const backoff = 1500 * attempt; // 1.5s, 3s
      await new Promise(r => setTimeout(r, backoff));
    }
  }

  if (!data) {
    throw lastErr || new Error(`PageSpeed Insights (${strategy}) failed after ${MAX_ATTEMPTS} attempts`);
  }
  const lighthouse = data.lighthouseResult || {};
  const audits = lighthouse.audits || {};
  const categories = lighthouse.categories || {};

  const perfScore = categories.performance?.score ?? null;

  // Try both INP audit keys (Google has renamed this a couple of times)
  const inpAudit =
    audits["interaction-to-next-paint"] ||
    audits["experimental-interaction-to-next-paint"];

  // --- Lab (Lighthouse) Core Web Vitals ---
  const coreWebVitalsLab = {
    // numericValue is in milliseconds for timing-based metrics
    lcp: audits["largest-contentful-paint"]?.numericValue ?? null,
    fcp: audits["first-contentful-paint"]?.numericValue ?? null,
    cls: audits["cumulative-layout-shift"]?.numericValue ?? null,
    tti: audits["interactive"]?.numericValue ?? null,
    inp: inpAudit?.numericValue ?? null,
  };

  // --- Simple issue counts based on Lighthouse audit scores ---
  let critical = 0;
  let warning = 0;

  for (const audit of Object.values(audits)) {
    const score =
      typeof audit?.score === "number" ? audit.score : null;
    if (score == null) continue;
    if (score < 0.5) critical += 1;
    else if (score < 0.9) warning += 1;
  }

  const issueCounts = { critical, warning };

  // --- CrUX (field) Core Web Vitals, if available ---
  const loadingExperience = data.loadingExperience || {};
  const originLoadingExperience = data.originLoadingExperience || {};

  const pageMetrics = (loadingExperience && loadingExperience.metrics) || {};
  const originMetrics =
    (originLoadingExperience && originLoadingExperience.metrics) || {};

  const pickMetric = (key) => pageMetrics[key] || originMetrics[key] || null;

  const lcpMetric = pickMetric("LARGEST_CONTENTFUL_PAINT_MS");
  const inpMetric =
    pickMetric("INTERACTION_TO_NEXT_PAINT") ||
    pickMetric("EXPERIMENTAL_INTERACTION_TO_NEXT_PAINT");
  const clsMetric = pickMetric("CUMULATIVE_LAYOUT_SHIFT_SCORE");

  const coreWebVitalsField = {
    // LCP and INP percentiles are reported in milliseconds
    lcp: {
      value:
        typeof lcpMetric?.percentile === "number"
          ? lcpMetric.percentile
          : null,
      category: lcpMetric?.category ?? null,
    },
    inp: {
      value:
        typeof inpMetric?.percentile === "number"
          ? inpMetric.percentile
          : null,
      category: inpMetric?.category ?? null,
    },
    // CLS percentile is reported as score * 100 (e.g. 10 => 0.10)
    cls: {
      value:
        typeof clsMetric?.percentile === "number"
          ? clsMetric.percentile / 100
          : null,
      category: clsMetric?.category ?? null,
    },
  };

  return {
    performanceScore:
      typeof perfScore === "number" ? perfScore : null,
    coreWebVitalsLab,
    coreWebVitalsField,
    issueCounts,
    raw: data,
  };
}

/**
 * 30-DAY CACHED wrapper (MongoDB, via getOrFetch). PSI data (perf score + Core
 * Web Vitals) is slow-moving, so we serve it from the same 30-day cache as the
 * SEO data instead of re-hitting Google on every report + the Step-1 warmup.
 * Keyed by domain + strategy (+ path for page-level reports) so mobile/desktop
 * and different pages never collide. Fail-safe: no DB → live fetch; a PSI failure
 * throws (unchanged) and is never cached, so a transient error self-heals.
 */
export async function fetchPsiForStrategy(url, strategy = "mobile") {
  if (!url) throw new Error("fetchPsiForStrategy: url is required");
  const domain = psiHostOf(url);
  let path = "/";
  try { path = new URL(url).pathname || "/"; } catch {}
  const dataType = path === "/" ? `psi:${strategy}` : `psi:${strategy}:${path}`;
  const { data } = await getOrFetch({
    domain,
    dataType,
    ttlDays: 30,
    source: "psi",
    fetchFn: () => _fetchPsiForStrategyLive(url, strategy),
  });
  return data;
}

/**
 * Backwards-compatible wrapper used by any existing code that expects
 * a { technicalSeo: { performanceScore, coreWebVitals } } shape.
 *
 * NOTE: This still calls PSI for a single strategy (default: mobile).
 * The /api/seo route now uses fetchPsiForStrategy() directly to fetch
 * both mobile and desktop scores.
 *
 * @param {string} url
 * @param {"mobile"|"desktop"} strategy
 */
export async function fetchPsi(url, strategy = "mobile") {
  const {
    performanceScore,
    coreWebVitalsLab,
    coreWebVitalsField,
    issueCounts,
    raw,
  } = await fetchPsiForStrategy(url, strategy);

  return {
    technicalSeo: {
      performanceScore,
      coreWebVitals: coreWebVitalsLab,
      coreWebVitalsField,
      issueCounts,
      _raw: raw,
    },
  };
}
