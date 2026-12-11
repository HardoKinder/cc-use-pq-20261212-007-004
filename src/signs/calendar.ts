import { id, time, revision, type Closure, type Event, type Item, type Proof, type Route } from "../program/events.js";
import { origins, type Program, typed } from "../program/intake.js";

function intersects(l: { start: number; end: number }, r: { start: number; end: number }) {
  return l.start < r.end && r.start < l.end;
}

export interface Timetable {
  route: Item<Route> | null;
  notices: string[];
  events: Item<Event>[];
  blocked: { display: string; revision: number; cause: string; origins: Proof[] }[];
}

export function closures(data: Program, area: string, stop: string, from: number, to: number) {
  const rows = typed(data, area, "closure");
  const scopes = new Set<string>();
  for (const item of rows) {
    if (item.record.stop === stop) {
      scopes.add(item.record.section);
    }
  }
  const conflicts = Array.from(data.conflicting).filter(([key, alternatives]) => key.startsWith(area + "/closure/")
    && alternatives.some(item => item.record.kind === "closure" && item.record.stop === stop));
  for (const [, rows] of conflicts) {
    if (rows[0].record.kind === "closure") {
      scopes.add(rows[0].record.section);
    }
  }
  const result: { section: string; reason: string; origins: Proof[] }[] = [];
  for (const scope of Array.from(scopes).sort()) {
    const eligible = rows.filter(x => x.record.section === scope);
    const competing = conflicts.filter(([, alternatives]) =>
      alternatives[0].record.kind === "closure" && alternatives[0].record.section === scope);
    const highest = eligible.reduce((n, item) => Math.max(n, item.record.revision), 0);
    const disputed = competing.filter(([, alternatives]) => alternatives[0].record.revision >= highest);
    if (disputed.some(([, a]) => a.some(item => item.record.kind === "closure" && item.record.stop === stop
      && intersects(item.record, { start: from, end: to })))) {
      result.push({ section: scope, reason: "closure contested", origins: origins(disputed.flatMap(([, a]) => a.flatMap(r => r.origins))) });
      continue;
    }
    const row = eligible.find(x => x.record.revision === highest);
    if (row?.record.stop === stop && intersects(row.record, { start: from, end: to })) {
      result.push({ section: scope, reason: row.record.reason, origins: origins(row.origins) });
    }
  }
  return result;
}

export function routeSchedule(data: Program, area: string, selected: number, from: number, until: number): Timetable {
  id(area);
  revision(selected);
  time(from);
  time(until);
  if (until <= from) {
    throw new RangeError("invalid programme window");
  }
  const result: Timetable = { route: null, notices: [], events: [], blocked: [] };
  const route = typed(data, area, "route").find(row => row.record.revision === selected);
  if (!route) {
    result.notices.push(data.conflicting.has(area + "/route/" + selected) ? "route version contested" : "route version absent");
    return result;
  }
  result.route = route;
  const eligible = typed(data, area, "event");
  const versions = new Map<string, Item<Event>[]>();
  for (const item of eligible) {
    const record = item.record;
    const items = versions.get(record.display) ?? [];
    items.push(item);
    versions.set(record.display, items);
  }
  for (const [key, variants] of data.conflicting) {
    if (!key.startsWith(area + "/event/") || !variants.some(item => item.record.kind === "event"
        && item.record.routeRevision === selected && intersects(item.record, { start: from, end: until }))) {
      continue;
    }
    const model = variants[0].record as Event;
    if (model.revision >= (versions.get(model.display) ?? []).reduce((max, item) => Math.max(max, item.record.revision), 0)) {
      result.blocked.push({ display: model.display, revision: model.revision, cause: "different event records",
        origins: origins(variants.flatMap(row => row.origins)) });
    }
  }
  const debated = new Set(result.blocked.map(x => x.display));
  for (const [display, records] of versions) {
    const latest = records.reduce((a, b) => a.record.revision > b.record.revision ? a : b);
    const e = latest.record;
    if (debated.has(display) || e.routeRevision !== selected || !intersects(e, { start: from, end: until })) {
      continue;
    }
    if (!route.record.stops.includes(e.stop)) {
      result.blocked.push({ display, revision: e.revision, cause: "stop outside route", origins: origins([...route.origins, ...latest.origins]) });
      continue;
    }
    const restricted = closures(data, area, e.stop, Math.max(e.start, from), Math.min(e.end, until));
    if (restricted.length) {
      result.blocked.push({ display, revision: e.revision, cause: "closed stop",
        origins: origins([...latest.origins, ...restricted.flatMap(row => row.origins)]) });
      continue;
    }
    result.events.push(latest);
  }
  result.events.sort((a, b) => a.record.start - b.record.start || a.record.display.localeCompare(b.record.display, "en"));
  result.blocked.sort((a, b) => a.display.localeCompare(b.display, "en") || a.revision - b.revision);
  return result;
}
