// src/lib/cost/parts.js
// Part catalogue: which part of a pull a paid call belongs to, with the label the admin cost view shows.
// DataForSEO parts come from the endpoint path; callers may name a part themselves.
export const DFS_PARTS = [
  [/dataforseo_labs\/google\/keywords_for_site/, "report_keywords_for_site"],
  [/content_generation\/generate_sub_topics/, "report_subtopics"],
  [/serp\/google\/organic/, "report_serp"],
  [/serp\/google\/maps/, "report_gmb_maps"],
  [/backlinks\/summary/, "report_backlinks"],
  [/backlinks\/referring_domains/, "report_referring_domains"],
  [/backlinks\/domain_intersection/, "report_keyword_gap_backlinks"],
  [/dataforseo_labs\/google\/domain_rank_overview/, "report_domain_rank"],
  [/dataforseo_labs\/google\/competitors_domain/, "report_competitors_domain"],
  [/dataforseo_labs\/google\/ranked_keywords/, "report_ranked_kw"],
  [/dataforseo_labs\/google\/bulk_keyword_difficulty/, "report_keyword_difficulty"],
  [/keywords_data\/google_ads\/search_volume/, "report_search_volume"],
  [/business_data\/google\/my_business_info/, "report_gmb_info"],
  [/business_data\/google\/reviews/, "report_gmb_reviews"],
  [/business_data\/google\/questions_and_answers/, "report_gmb_qa"],
  [/on_page\//, "report_onpage"],
];

export function dfsPartFor(endpoint) {
  const e = String(endpoint || "");
  for (const [re, part] of DFS_PARTS) if (re.test(e)) return part;
  return "report_dataforseo_other";
}

export const PART_LABELS = {
  report_keywords_for_site: "Keywords for the site",
  report_subtopics: "Sub topics",
  report_serp: "Google search results",
  report_serp_top3: "Google search results (top keywords)",
  report_indexed_count: "Indexed pages count",
  report_gmb_maps: "Google Maps listing lookup",
  report_gmb_directories: "Directory listings",
  report_backlinks: "Backlink summary",
  report_referring_domains: "Referring domains",
  report_keyword_gap_backlinks: "Backlink overlap",
  report_domain_rank: "Domain rank overview",
  report_competitors_domain: "Competitor domains",
  report_ranked_kw: "Ranked keywords",
  report_keyword_gap_ranked: "Keyword gap: ranked keywords",
  report_keyword_gap_serp: "Keyword gap: search results",
  report_keyword_difficulty: "Keyword difficulty",
  report_search_volume: "Search volume",
  report_gmb_info: "Business profile",
  report_gmb_reviews: "Business reviews",
  report_gmb_qa: "Business questions and answers",
  report_onpage: "On page audit",
  report_dataforseo_other: "Other DataForSEO call",
  moz_url_metrics: "Moz domain metrics",
  moz_linking_domains: "Moz linking domains",
  psi: "PageSpeed Insights",
  apyhub_extract: "ApyHub page text",
  rapidapi_audit: "RapidAPI backlink fallback",
};

export const partLabel = (part) => PART_LABELS[part] || String(part || "").replace(/^report_|^claude_/, (m) => (m === "claude_" ? "Claude: " : "")).replace(/_/g, " ");

export const claudePart = (meta = {}) => `claude_${String(meta.part || meta.label || meta.api || "call").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 60) || "call"}`;
