// src/lib/plugin/contentAi.js
// Content AI for the WordPress block editor (Rank Math parity, owner 2026-12-15). The plugin never calls Claude or
// DataForSEO itself: it calls the app (signed), the app charges credits, the internal caps still apply, and only
// real data comes back.
//   research(keyword)  DataForSEO Labs related keywords: volume, difficulty, intent (real numbers or null)
//   suggest(site, ...) headings and questions from the real Google results (People also ask, related searches) and
//                      internal link candidates from the site's own synced inventory
//   write(...)         Claude writes or improves one paragraph (claudeChat: inside the monthly Claude limit)
import { dfsFetch } from "../cost/dfs.js";
import { claudeChat } from "../claude/client.js";
import { getCollection } from "../cache/mongo.js";

const auth = () => {
  const l = process.env.DATAFORSEO_LOGIN, p = process.env.DATAFORSEO_PASSWORD;
  return l && p ? `Basic ${Buffer.from(`${l}:${p}`).toString("base64")}` : null;
};
export const cleanKeyword = (k) => String(k || "").replace(/\s+/g, " ").trim().slice(0, 100);
const post = async (url, body, part, fetchImpl) => {
  const a = auth();
  if (!a) return null;
  const res = await fetchImpl(url, { method: "POST", headers: { Authorization: a, "Content-Type": "application/json" }, body: JSON.stringify(body) }, { part });
  return res.ok ? res.json().catch(() => null) : null;
};

export function parseRelated(json) {
  const items = json?.tasks?.[0]?.result?.[0]?.items || [];
  return items.map((i) => {
    const kd = i?.keyword_data || i;
    return { keyword: kd?.keyword || null, volume: kd?.keyword_info?.search_volume ?? null, cpc: kd?.keyword_info?.cpc ?? null,
      difficulty: kd?.keyword_properties?.keyword_difficulty ?? null, intent: kd?.search_intent_info?.main_intent ?? null };
  }).filter((x) => x.keyword).slice(0, 30);
}

export async function research({ keyword, location_name = "United States", language_code = "en", fetchImpl = dfsFetch }) {
  const kw = cleanKeyword(keyword);
  if (!kw) return { error: "Add a focus keyword." };
  const json = await post("https://api.dataforseo.com/v3/dataforseo_labs/google/related_keywords/live",
    [{ keyword: kw, location_name, language_code, depth: 1, limit: 30, include_seed_keyword: true }], "content_ai_research", fetchImpl);
  if (!json) return { error: "Keyword data is not available right now." };
  return { keyword: kw, location_name, keywords: parseRelated(json) };
}

export function parseSerp(json) {
  const items = json?.tasks?.[0]?.result?.[0]?.items || [];
  const questions = [], related = [], headings = [];
  for (const it of items) {
    if (it?.type === "people_also_ask") for (const q of it.items || []) if (q?.title) questions.push(q.title);
    if (it?.type === "related_searches") for (const r of it.items || []) if (typeof r === "string") related.push(r);
    if (it?.type === "organic" && it.title && headings.length < 10) headings.push({ title: it.title, url: it.url || null, rank: it.rank_absolute ?? null });
  }
  return { questions: [...new Set(questions)].slice(0, 10), related_searches: [...new Set(related)].slice(0, 10), top_results: headings };
}

// Internal link candidates: published URLs from the latest inventory sync whose title shares a word with the keyword.
export async function linkCandidates(site, keyword, colImpl = getCollection) {
  const sc = await colImpl("plugin_sites"); const inv = await colImpl("plugin_inventory");
  const s = sc ? await sc.findOne({ site_id: site.site_id }, { projection: { last_inventory: 1 } }) : null;
  const sync = s?.last_inventory?.sync_id;
  if (!sync || !inv) return [];
  const items = (await inv.find({ site_id: site.site_id, sync_id: sync }, { projection: { items: 1 } }).toArray()).flatMap((b) => b.items || []);
  const words = cleanKeyword(keyword).toLowerCase().split(" ").filter((w) => w.length > 2);
  return items.filter((i) => i.status === "publish" && i.url && i.title)
    .map((i) => ({ url: i.url, title: i.title, score: words.filter((w) => String(i.title).toLowerCase().includes(w)).length }))
    .filter((i) => i.score > 0).sort((a, b) => b.score - a.score).slice(0, 10).map(({ url, title }) => ({ url, title }));
}

export async function suggest({ site, keyword, location_name = "United States", language_code = "en", fetchImpl = dfsFetch, colImpl = getCollection }) {
  const kw = cleanKeyword(keyword);
  if (!kw) return { error: "Add a focus keyword." };
  const json = await post("https://api.dataforseo.com/v3/serp/google/organic/live/advanced",
    [{ keyword: kw, location_name, language_code, depth: 10 }], "content_ai_suggest", fetchImpl);
  if (!json) return { error: "Search result data is not available right now." };
  return { keyword: kw, ...parseSerp(json), links: await linkCandidates(site, kw, colImpl) };
}

export const WRITE_MODES = ["write", "improve"];
export const MAX_TEXT = 4000;
export async function write({ mode, keyword, heading = "", text = "", tone = "", chat = claudeChat, site = null }) {
  if (!WRITE_MODES.includes(mode)) return { error: "Choose write or improve." };
  const kw = cleanKeyword(keyword);
  const t = String(text || "").slice(0, MAX_TEXT);
  if (mode === "improve" && !t.trim()) return { error: "Select a paragraph to improve." };
  if (mode === "write" && !kw && !String(heading).trim()) return { error: "Add a focus keyword or a heading." };
  const sys = "You write web copy for a business website. Plain, specific, helpful sentences. No em dashes or en dashes. No invented facts, prices, statistics or claims about the business. Return only the paragraph text.";
  const user = mode === "write"
    ? `Write one paragraph (60 to 120 words) for the section "${String(heading).slice(0, 200)}" of a page about "${kw}".${tone ? ` Tone: ${String(tone).slice(0, 40)}.` : ""}`
    : `Improve this paragraph for clarity and for the topic "${kw || "the page topic"}". Keep its meaning and every fact. Paragraph:\n\n${t}`;
  const r = await chat({ messages: [{ role: "system", content: sys }, { role: "user", content: user }], max_tokens: 400, temperature: 0.4, meta: { domain: site?.host || null, api: "plugin/content-ai/write", label: `content_ai_${mode}` } });
  const out = String(r?.content ?? r?.text ?? r ?? "").replace(/[–—]/g, ", ").trim();
  return out ? { text: out } : { error: "No text came back. Try again." };
}
