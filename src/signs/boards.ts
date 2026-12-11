import { type Locale, type Proof, cleanText, integer } from "../program/events.js";
import { origins, type Program } from "../program/intake.js";
import { routeSchedule } from "./calendar.js";
import { localeReview } from "./localized.js";

export type PublicNotice = {
  display: string;
  revision: number;
  stop: string;
  start: number;
  end: number;
  requested: Locale;
  language: Locale;
  text: string;
  fallback: boolean;
  witnesses: Proof[];
};

export interface Board {
  area: string;
  revision: number;
  from: number;
  to: number;
  locales: Locale[];
  name: string | null;
  notices: PublicNotice[];
  unavailable: { display: string; revision: number; language: Locale | null; cause: string; proofs: Proof[] }[];
  issues: string[];
}

export function assembleBoard(data: Program, area: string, version: number, first: number, last: number, locales: Locale[]): Board {
  const chosen = Array.from(new Set(locales)).sort() as Locale[];
  if (!chosen.length || chosen.some(x => !["zh", "en", "yue"].includes(x))) {
    throw new RangeError("invalid board language selection");
  }
  const schedule = routeSchedule(data, area, version, first, last);
  const result: Board = { area, revision: version, from: first, to: last, locales: chosen,
    name: schedule.route?.record.name ?? null, notices: [], unavailable: [], issues: schedule.notices };
  for (const row of schedule.blocked) {
    result.unavailable.push({ ...row, language: null, proofs: row.origins });
  }
  if (!schedule.route) {
    return result;
  }
  for (const item of schedule.events) {
    const { display, revision, stop, start, end } = item.record;
    for (const requested of chosen) {
      const found = localeReview(data, item.record, requested);
      const fallback = requested !== "zh" && found.status === "pending" ? localeReview(data, item.record, "zh") : null;
      const rendered = found.status === "approved" ? found : fallback?.status === "approved" ? fallback : null;
      if (!rendered?.text) {
        result.unavailable.push({ display, revision, language: requested, cause: "caption " + found.status,
          proofs: origins([...item.origins, ...found.origins, ...fallback?.origins ?? []]) });
        continue;
      }
      result.notices.push({ display, revision, stop, start, end, requested, language: rendered.locale,
        text: cleanText(rendered.text), fallback: rendered.locale !== requested,
        witnesses: origins([...schedule.route.origins, ...item.origins, ...rendered.origins]) });
    }
  }
  return result;
}

export function boardDiff(before: Board, after: Board, limit: number) {
  integer(limit, 1, 200, "change limit");
  if (before.area !== after.area || before.from !== after.from || before.to !== after.to
      || JSON.stringify(before.locales) !== JSON.stringify(after.locales)) {
    throw new RangeError("compared boards use different scopes");
  }
  const tag = (row: PublicNotice) => row.display + "/" + row.requested;
  const prior = new Map(before.notices.map(row => [tag(row), row]));
  const present = new Map(after.notices.map(row => [tag(row), row]));
  const entries = [];
  const changes = { added: 0, removed: 0, revised: 0 };
  for (const id of Array.from(new Set([...prior.keys(), ...present.keys()])).sort()) {
    const a = prior.get(id);
    const b = present.get(id);
    if (JSON.stringify(a) === JSON.stringify(b)) {
      continue;
    }
    const state = !a ? "added" : !b ? "removed" : "revised";
    changes[state]++;
    if (entries.length < limit) {
      entries.push({ id, state, before: a ?? null, after: b ?? null });
    }
  }
  const count = changes.added + changes.removed + changes.revised;
  return { area: before.area, changes, count, remaining: count - entries.length, entries };
}
