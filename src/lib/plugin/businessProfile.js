// src/lib/plugin/businessProfile.js
// Business profile (spec DF-PRODUCT-SPEC-01: business_profiles, "edited by people, versioned").
// Every save inserts a new version in ve_business_profiles; the engine reads the latest one for
// target locations, language, brand names, services and competitors.
//
// The draft offered before the first save is built only from what the site itself says
// (WordPress site name, the country the last analysis used, the crawled page titles). Nothing is
// invented: a field the site does not show stays empty for a person to fill in.
import { getCollection } from "@/lib/cache/mongo";

// Spaces collapsed; no space before punctuation (QA X-32: "Sites you edit yourself ." from a heading with inline tags).
export const clean = (s, max = 120) => String(s ?? "").replace(/\s+/g, " ").replace(/ ([.,;:!?])(?=\s|$)/g, "$1").trim().slice(0, max);
const list = (a, max, len) => [...new Set((Array.isArray(a) ? a : []).map((x) => clean(x, len)).filter(Boolean))].slice(0, max);
const bare = (h) => String(h || "").toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
const urlOk = (u) => /^https?:\/\/[^\s]+\.[^\s]+/i.test(u);

export const PROFILE_LIMITS = { services: 15, old_names: 5, competitors: 15, case_studies: 20, locations: 10, cities: 15 };

export function normaliseProfile(input) {
  const p = input || {};
  const locations = (Array.isArray(p.locations) ? p.locations : [])
    .map((l) => ({ country: clean(l?.country, 60), cities: list(l?.cities, PROFILE_LIMITS.cities, 60) }))
    .filter((l) => l.country)
    .filter((l, i, a) => a.findIndex((x) => x.country.toLowerCase() === l.country.toLowerCase()) === i)
    .slice(0, PROFILE_LIMITS.locations);
  const competitors = (Array.isArray(p.competitors) ? p.competitors : [])
    .map((c) => ({ name: clean(c?.name, 80), domain: bare(clean(c?.domain, 120)) }))
    .filter((c) => c.name || c.domain)
    .slice(0, PROFILE_LIMITS.competitors);
  const lang = clean(p.language_code, 5).toLowerCase();
  return {
    brand_name: clean(p.brand_name, 80),
    legal_name: clean(p.legal_name, 120),
    old_names: list(p.old_names, PROFILE_LIMITS.old_names, 80),
    services: list(p.services, PROFILE_LIMITS.services, 80),
    competitors,
    case_studies: list(p.case_studies, PROFILE_LIMITS.case_studies, 300).filter(urlOk),
    locations,
    language_code: /^[a-z]{2}$/.test(lang) ? lang : "en",
  };
}

export async function getProfile(siteId) {
  const c = await getCollection("ve_business_profiles");
  return c.findOne({ site_id: siteId }, { sort: { version: -1 } });
}

export async function profileHistory(siteId, limit = 10) {
  const c = await getCollection("ve_business_profiles");
  return c.find({ site_id: siteId }, { projection: { version: 1, created_at: 1, created_by: 1, changed: 1 } })
    .sort({ version: -1 }).limit(limit).toArray();
}

const FIELDS = ["brand_name", "legal_name", "old_names", "services", "competitors", "case_studies", "locations", "language_code"];

export async function saveProfile(site, input, by) {
  const data = normaliseProfile(input);
  if (!data.locations.length) return { error: "Add at least one target country." };
  const c = await getCollection("ve_business_profiles");
  const last = await getProfile(site.site_id);
  const changed = FIELDS.filter((f) => JSON.stringify(last?.[f] ?? null) !== JSON.stringify(data[f]));
  if (last && !changed.length) return { ok: true, unchanged: true, profile: last };
  const doc = { site_id: site.site_id, host: site.host, version: (last?.version || 0) + 1, ...data, changed, created_at: new Date(), created_by: by };
  try {
    doc._id = (await c.insertOne(doc)).insertedId;
  } catch (e) {
    if (e?.code === 11000) return { error: "Someone saved the profile at the same moment. Reload and try again." };
    throw e;
  }
  return { ok: true, profile: doc };
}

// Draft from the site's own signals only. Returned unsaved, marked as a draft.
export async function draftProfile(site) {
  const meta = site.meta || {};
  const dfs = await (await getCollection("ve_dfs_snapshots")).findOne(
    { site_id: site.site_id, location_name: { $ne: null } }, { sort: { created_at: -1 }, projection: { location_name: 1, location_source: 1 } });
  const crawl = await (await getCollection("ve_crawls")).findOne({ site_id: site.site_id }, { sort: { created_at: -1 }, projection: { _id: 1 } });
  let services = [];
  if (crawl) {
    const pages = await (await getCollection("ve_crawl_pages")).find(
      { crawl_id: crawl._id, url: { $regex: "/(services?|solutions?)/[^/]+/?$", $options: "i" } }, { projection: { h1: 1, title: 1 } }).limit(30).toArray();
    services = pages.map((p) => (Array.isArray(p.h1) ? p.h1[0] : p.h1) || String(p.title || "").split(/[|\-–—]/)[0]).map((s) => clean(s, 80)).filter(Boolean);
  }
  const name = clean(meta.site_name, 80);
  return {
    draft: true,
    sources: {
      brand_name: name ? "WordPress site name" : null,
      locations: dfs?.location_name ? `country used by the last analysis (${dfs.location_source || "engine"})` : null,
      services: services.length ? "service pages found in the crawl" : null,
    },
    ...normaliseProfile({
      brand_name: name,
      services,
      locations: dfs?.location_name ? [{ country: dfs.location_name, cities: [] }] : [],
      language_code: String(meta.locale || "en").slice(0, 2),
    }),
  };
}

export async function ensureProfileIndexes() {
  const c = await getCollection("ve_business_profiles");
  await c.createIndex({ site_id: 1, version: -1 }, { unique: true });
}
