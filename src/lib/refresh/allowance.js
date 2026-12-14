// src/lib/refresh/allowance.js
// REF-05: how often a person may refresh paid data. The DoctorFizz admin sets it per USER in the admin console
// (users.refresh_permission = { cadence, set_by, set_at }); it applies to every website of that user. An optional
// per website override (ve_refresh_settings.allowance_override) wins over it. No setting: Monthly.
// Clients never see the cadence: they get only whether they can refresh now and the date of the next refresh.
// No "@/..." imports: refreshCore.js and the tests use this file directly.
import { ObjectId } from "mongodb";

export const CADENCES = [
  { key: "daily", label: "Daily", days: 1 },
  { key: "weekly", label: "Weekly", days: 7 },
  { key: "biweekly", label: "Every 2 weeks", days: 14 },
  { key: "monthly", label: "Monthly", days: null, months: 1 },
];
export const DEFAULT_CADENCE = "monthly";
export const isCadence = (k) => CADENCES.some((c) => c.key === k);
export const cadenceOf = (k) => CADENCES.find((c) => c.key === k) || CADENCES.find((c) => c.key === DEFAULT_CADENCE);
const DAY = 86400000;

// Site override, then the user's setting, then Monthly.
export function effectiveCadence({ user = null, siteOverride = null } = {}) {
  if (isCadence(siteOverride)) return { cadence: siteOverride, source: "site" };
  const u = user?.refresh_permission?.cadence;
  if (isCadence(u)) return { cadence: u, source: "user" };
  return { cadence: DEFAULT_CADENCE, source: "default" };
}

// Calendar month step that keeps the day where it can (31 Jan + 1 month = 28 or 29 Feb), in UTC.
function addMonthsUTC(d, months) {
  const x = new Date(d);
  const y = x.getUTCFullYear(), m = x.getUTCMonth() + months, day = x.getUTCDate();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(day, last), x.getUTCHours(), x.getUTCMinutes(), x.getUTCSeconds(), x.getUTCMilliseconds()));
}

// When data dated dataDate may next be refreshed. No data yet: now (allowed).
export function nextAllowedAt(dataDate, cadence) {
  if (!dataDate) return null;
  const c = cadenceOf(cadence);
  const t = new Date(dataDate);
  if (!Number.isFinite(t.getTime())) return null;
  return c.months ? addMonthsUTC(t, c.months) : new Date(t.getTime() + c.days * DAY);
}

// The newest data date that would allow a refresh at `now` (inverse of nextAllowedAt), for atomic claims.
export function latestAllowedDataDate(now, cadence) {
  const c = cadenceOf(cadence);
  return c.months ? addMonthsUTC(new Date(now), -c.months) : new Date(new Date(now).getTime() - c.days * DAY);
}

export const canRefreshAt = (dataDate, cadence, now = new Date()) => {
  const next = nextAllowedAt(dataDate, cadence);
  return !next || new Date(now).getTime() >= next.getTime();
};

const idQuery = (id) => { try { return { _id: new ObjectId(String(id)) }; } catch { return { _id: String(id) }; } };

// The account a website belongs to (plugin_sites.linked_user_id), or null. col(name) → Collection.
export async function resolveUserForSite(col, site) {
  if (!site?.linked_user_id) return null;
  const uc = await col("users");
  if (!uc) return null;
  return (await uc.findOne(idQuery(site.linked_user_id), { projection: { email: 1, refresh_permission: 1, role: 1, disabled: 1 } }))
    || (await uc.findOne({ _id: String(site.linked_user_id) }, { projection: { email: 1, refresh_permission: 1, role: 1, disabled: 1 } }));
}

// Who a website's spend is attributed to (D7): its linked account, else the admin who created its plugin key.
export async function costUserForSite(col, site) {
  const u = await resolveUserForSite(col, site);
  if (u) return { id: String(u._id), email: u.email || null, via: "linked" };
  if (!site?.key_id) return null;
  const kc = await col("plugin_api_keys");
  const key = kc ? await kc.findOne({ key_id: site.key_id }, { projection: { created_by: 1 } }) : null;
  if (!key?.created_by) return null;
  const uc = await col("users");
  const admin = uc ? await uc.findOne({ email: String(key.created_by).toLowerCase() }, { projection: { email: 1 } }) : null;
  return admin ? { id: String(admin._id), email: admin.email, via: "key_admin" } : { id: null, email: String(key.created_by).toLowerCase(), via: "key_admin" };
}
