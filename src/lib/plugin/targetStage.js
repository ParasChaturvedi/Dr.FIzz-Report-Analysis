// 03 Target stage line for the SitesPanel pipeline nav. The target map (engine target.py, ve_targets) is the
// stage's output; AI answer checks are shown beside it. Pure function: [label, tone, line].
// tone: "ok" (map built), "wait" (shortlist ready, map is built on the next AI answer check), "idle" (no shortlist).
export function targetLine(d) {
  const engines = Object.values(d?.target?.engines || {});
  const runs = engines.reduce((n, e) => n + (e.runs || 0), 0);
  const noAns = engines.reduce((n, e) => n + (e.no_answer || 0), 0);
  const p = d?.target?.ai_period;
  const ai = runs || noAns
    ? ` ${runs + noAns} AI runs checked, ${runs} answered.${p ? ` Runs ${p.label ? `for ${p.label}` : "this month"}: ${p.passes_done} of ${p.runs_planned} done.` : ""}`
    : "";
  const map = d?.target?.map || [];
  if (map.length) {
    const create = map.filter((x) => x.action === "create").length;
    const v = d.target.map_run?.map_version;
    return ["Target", "ok", `${map.length} ${map.length === 1 ? "target" : "targets"}${v ? ` (map v${v})` : ""}: ${map.length - create} to optimise, ${create} to create.${ai}`];
  }
  if (d?.shortlist?.keyword_set || d?.shortlist?.prompt_set) return ["Target", "wait", `Shortlist ready. Pages are matched on the next AI answer check.${ai}`];
  return ["Target", runs || noAns ? "ok" : "idle", runs || noAns ? ai.trim() : "Starts after the shortlist."];
}
