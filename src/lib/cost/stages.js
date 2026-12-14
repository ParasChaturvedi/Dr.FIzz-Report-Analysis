// src/lib/cost/stages.js
// REF-06c: the stage of a report run that a paid call belongs to, so the admin Costs view can show one report from
// onboarding step 1 to the final report, stage by stage, with totals. Pure module (no database), shared by the
// server (reportScope.js, schema.js, adminLedger.js) and the tests.
//
// Stage of a request: the x-df-stage header when it names a known stage (a route called from a later stage, e.g.
// the competitor suggest route during the report run, or the internal calls of the competitor audit), else the
// route path. Events of the VPS GEO worker carry geo_scan.
export const REPORT_STAGES = [
  { id: "onboarding_taxonomy", phase: "onboarding", step: 1, label: "Step 1: Business details" },
  { id: "onboarding_bootstrap", phase: "onboarding", step: 2, label: "Step 2: Website analysis" },
  { id: "onboarding_keywords", phase: "onboarding", step: 3, label: "Step 3: Keywords" },
  { id: "onboarding_competitors", phase: "onboarding", step: 4, label: "Step 4: Competitors" },
  { id: "onboarding_geo_prompts", phase: "onboarding", step: 5, label: "Step 5: GEO prompts" },
  { id: "onboarding_validate", phase: "onboarding", step: 6, label: "Step 6: Input check" },
  { id: "validation", phase: "report", label: "Report: website validation" },
  { id: "crawl", phase: "report", label: "Report: website crawl" },
  { id: "seo", phase: "report", label: "Report: SEO data" },
  { id: "gmb", phase: "report", label: "Report: Google Business Profile" },
  { id: "competitors", phase: "report", label: "Report: competitors" },
  { id: "keyword_gap", phase: "report", label: "Report: keyword gap" },
  { id: "competitor_audit", phase: "report", label: "Report: competitor audit" },
  { id: "geo_scan", phase: "report", label: "Report: GEO scan" },
  { id: "strategic_plan", phase: "report", label: "Report: strategic plan" },
  { id: "analysis", phase: "report", label: "Report: analysis and final report" },
];
export const STAGE_IDS = REPORT_STAGES.map((s) => s.id);
const BY_ID = Object.fromEntries(REPORT_STAGES.map((s, i) => [s.id, { ...s, order: i }]));
export const UNSTAGED = "unstaged";

export const normStage = (s) => (typeof s === "string" && BY_ID[s.trim()] ? s.trim() : null);
export const stageLabel = (id) => BY_ID[id]?.label || "No stage recorded";
export const stageOrder = (id) => (BY_ID[id] ? BY_ID[id].order : REPORT_STAGES.length);

// Route path -> stage. First match wins, so the longer paths come first.
const PATHS = [
  [/^\/api\/seo\/business-taxonomy\b/, "onboarding_taxonomy"],
  [/^\/api\/onboarding\/bootstrap\b/, "onboarding_bootstrap"],
  [/^\/api\/keywords\/(suggest|page-suggest)\b/, "onboarding_keywords"],
  [/^\/api\/competitors\/suggest\b/, "onboarding_competitors"],
  [/^\/api\/seo\/geo\/prompts\//, "onboarding_geo_prompts"],
  [/^\/api\/seo\/validate-inputs\b/, "onboarding_validate"],
  [/^\/api\/seo\/website-validation\b/, "validation"],
  [/^\/api\/seo\/(website-crawl|onpage-audit)\b/, "crawl"],
  [/^\/api\/seo\/gmb\b/, "gmb"],
  [/^\/api\/seo\/keyword-gap\b/, "keyword_gap"],
  [/^\/api\/seo\/competitor-audit\b/, "competitor_audit"],
  [/^\/api\/seo\/(geo\/ensure|geo-scan)\b/, "geo_scan"],
  [/^\/api\/seo\/strategic-plan\b/, "strategic_plan"],
  [/^\/api\/report\/(generate-analysis|cached)\b/, "analysis"],
  [/^\/api\/seo\/info-stats\b/, "seo"],
  [/^\/api\/seo\/?$/, "seo"],
];

export function stageForPath(pathname) {
  const p = String(pathname || "");
  for (const [re, id] of PATHS) if (re.test(p)) return id;
  return null;
}

// Stage of one request: a valid x-df-stage header wins, else the route path.
export function stageOfRequest(req) {
  const h = normStage(req?.headers?.get?.("x-df-stage") || "");
  if (h) return h;
  try { return stageForPath(new URL(req.url).pathname); } catch { return null; }
}
