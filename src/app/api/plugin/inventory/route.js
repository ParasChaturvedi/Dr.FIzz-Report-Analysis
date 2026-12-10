// POST /api/plugin/inventory   (signed by the plugin)
// Receives the site's content inventory (published posts/pages + their SEO meta)
// in batches. Each batch is stored immutably under its sync_id; when every batch
// of a sync has arrived, the site's last_inventory pointer moves to it and older
// syncs of the site are pruned (the 2 newest sync_ids stay).
// Body: { sync_id, batch, total_batches, total_items, items: [...] }
import { NextResponse } from "next/server";
import { authErrorBody, ensurePluginIndexes, inventoryCol, pruneInventory, touchSite, verifySignedRequest } from "@/lib/plugin/sites";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_ITEMS = 200;
const s = (v, n) => (v == null ? null : String(v).slice(0, n));

function cleanItem(it = {}) {
  const seo = it.seo || {};
  return {
    id: Number(it.id) || null,
    type: s(it.type, 40),
    status: s(it.status, 20),
    url: s(it.url, 2048),
    title: s(it.title, 500),
    published_gmt: s(it.published_gmt, 30),
    modified_gmt: s(it.modified_gmt, 30),
    builder: s(it.builder, 20),
    word_count: Number.isFinite(Number(it.word_count)) ? Number(it.word_count) : null,
    seo: {
      plugin: s(seo.plugin, 20),
      read: seo.read === false ? false : true,
      title: s(seo.title, 500),
      description: s(seo.description, 1000),
      title_templated: !!seo.title_templated,
      description_templated: !!seo.description_templated,
      focus_keyword: s(seo.focus_keyword, 200),
      canonical: s(seo.canonical, 2048),
      noindex: seo.noindex == null ? null : !!seo.noindex,
    },
  };
}

export async function POST(req) {
  const v = await verifySignedRequest(req);
  if (v.error) return NextResponse.json(authErrorBody(v), { status: v.status });
  const { site, body } = v;

  const syncId = s(body.sync_id, 64);
  const batch = Number(body.batch);
  const totalBatches = Number(body.total_batches);
  const items = Array.isArray(body.items) ? body.items : [];
  if (!syncId || !/^[A-Za-z0-9_-]+$/.test(syncId)) return NextResponse.json({ ok: false, error: "bad sync_id" }, { status: 400 });
  if (!Number.isInteger(batch) || !Number.isInteger(totalBatches) || batch < 0 || totalBatches < 1 || batch >= totalBatches || totalBatches > 1000) {
    return NextResponse.json({ ok: false, error: "bad batch numbers" }, { status: 400 });
  }
  if (items.length > MAX_ITEMS) return NextResponse.json({ ok: false, error: `at most ${MAX_ITEMS} items per batch` }, { status: 413 });

  await ensurePluginIndexes();
  const col = await inventoryCol();
  if (!col) return NextResponse.json({ ok: false, error: "DB unavailable" }, { status: 503 });
  try {
    await col.insertOne({
      site_id: site.site_id,
      sync_id: syncId,
      batch,
      total_batches: totalBatches,
      items: items.map(cleanItem),
      received_at: new Date(),
    });
  } catch (e) {
    if (e?.code !== 11000) throw e; // a retried batch is already stored: idempotent
  }

  const received = await col.countDocuments({ site_id: site.site_id, sync_id: syncId });
  const complete = received >= totalBatches;
  const set = {};
  if (complete) {
    const agg = await col.aggregate([
      { $match: { site_id: site.site_id, sync_id: syncId } },
      { $project: { n: { $size: "$items" } } },
      { $group: { _id: null, n: { $sum: "$n" } } },
    ]).toArray();
    set.last_inventory = { sync_id: syncId, items: agg[0]?.n || 0, batches: totalBatches, completed_at: new Date() };
  }
  await touchSite(site.site_id, set);
  // Retention (QA CONN-09): once the pointer is on the completed sync, keep it and the newest other
  // sync of this site; older batches of this site only are deleted. Never fails the upload.
  if (complete) { try { await pruneInventory(site.site_id, syncId, col); } catch { /* retried at the next completed sync */ } }
  return NextResponse.json({ ok: true, received, total_batches: totalBatches, complete });
}
