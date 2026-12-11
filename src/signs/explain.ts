import { id, integer, type Locale, type Proof } from "../program/events.js";
import { type Program, origins, typed } from "../program/intake.js";
import { localeReview } from "./localized.js";
import { routeSchedule } from "./calendar.js";

export function explainDisplay(program: Program, area: string, version: number, from: number, to: number,
  display: string, locale: Locale) {
  id(display);
  const schedule = routeSchedule(program, area, version, from, to);
  const item = schedule.events.find(row => row.record.display === display);
  const blocked = schedule.blocked.filter(row => row.display === display);
  if (!item) {
    return { display, found: false as const, area, version, locale, issues: schedule.notices,
      blocks: blocked, known: typed(program, area, "event").filter(row => row.record.display === display).map(row => row.record.revision) };
  }
  const native = localeReview(program, item.record, locale);
  const fallback = native.status === "pending" && native.locale !== "zh"
    ? localeReview(program, item.record, "zh") : null;
  const rendered = native.status === "approved" ? native : fallback?.status === "approved" ? fallback : null;
  return { display, found: true as const, area, version, locale, item: item.record,
    requested: native, fallback, publicText: rendered?.text ?? null,
    signLanguage: rendered?.locale ?? null,
    reasons: rendered ? [] : ["the requested text has no accepted independent review"],
    evidence: origins([...item.origins, ...schedule.route?.origins ?? [], ...native.origins, ...fallback?.origins ?? []]) };
}

interface AuditRow {
  display: string;
  stop: string;
  from: number;
  to: number;
  minutes: number;
  evidence: Proof[];
}

export function overlappingDisplays(program: Program, area: string, version: number, from: number, to: number, limit: number) {
  integer(limit, 1, 200, "conflict cap");
  const schedule = routeSchedule(program, area, version, from, to);
  const byStop = new Map<string, typeof schedule.events>();
  for (const row of schedule.events) {
    const group = byStop.get(row.record.stop) ?? [];
    group.push(row);
    byStop.set(row.record.stop, group);
  }
  let count = 0;
  const collisions: Array<{ stop: string; left: string; right: string; from: number; to: number; evidence: Proof[] }> = [];
  const accepted: AuditRow[] = [];
  for (const [stop, rows] of Array.from(byStop).sort(([a], [b]) => a.localeCompare(b, "en"))) {
    if (rows.length > 256) {
      throw new RangeError("too many scheduled displays at one stop");
    }
    let active: typeof schedule.events = [];
    const disputed = new Set<string>();
    for (const next of rows) {
      const begin = Math.max(next.record.start, from);
      const end = Math.min(next.record.end, to);
      active = active.filter(row => row.record.end > begin);
      for (const prior of active) {
        const through = Math.min(end, prior.record.end);
        if (through <= begin) {
          continue;
        }
        disputed.add(prior.record.display);
        disputed.add(next.record.display);
        count++;
        if (collisions.length < limit) {
          collisions.push({ stop, left: prior.record.display, right: next.record.display, from: begin, to: through,
            evidence: origins([...prior.origins, ...next.origins]) });
        }
      }
      active.push(next);
    }
    for (const item of rows) {
      if (!disputed.has(item.record.display)) {
        const start = Math.max(item.record.start, from);
        const end = Math.min(item.record.end, to);
        accepted.push({ display: item.record.display, stop, from: start, to: end, minutes: end - start, evidence: origins(item.origins) });
      }
    }
  }
  return { area, version, from, to, usable: accepted.length, collisions: count,
    results: collisions, omitted: count - collisions.length, usableWindow: accepted.slice(0, limit) };
}

export function routeHandoff(program: Program, area: string, first: number, next: number) {
  if (next <= first) {
    throw new RangeError("provide older and newer route revisions");
  }
  const known = typed(program, id(area), "route");
  const earlier = known.find(r => r.record.revision === first);
  const later = known.find(r => r.record.revision === next);
  if (!earlier || !later) {
    return { valid: false as const, reason: "a route snapshot is missing or disputed" };
  }
  const old = new Map(earlier.record.stops.map((stop, i) => [stop, i]));
  const newest = new Map(later.record.stops.map((stop, i) => [stop, i]));
  const removed = earlier.record.stops.filter(stop => !newest.has(stop));
  const added = later.record.stops.filter(stop => !old.has(stop));
  const moved = later.record.stops.filter(stop => old.has(stop) && old.get(stop) !== newest.get(stop));
  const scheduled = typed(program, area, "event").filter(row => row.record.routeRevision === first && removed.includes(row.record.stop))
    .map(row => ({ display: row.record.display, stop: row.record.stop, from: row.record.start, to: row.record.end, evidence: row.origins }));
  return { valid: true as const, area, first, next, removed, added, moved,
    currentName: later.record.name, previousName: earlier.record.name, needsReview: scheduled,
    proofs: origins([...earlier.origins, ...later.origins]) };
}
