import { id, integer, time, type Locale, type Proof } from "../program/events.js";
import { type Program, typed, origins } from "../program/intake.js";
import { assembleBoard } from "./boards.js";
import { captionHistory, LANGUAGES } from "./localized.js";
import { closures } from "./calendar.js";

export function issueRegister(program: Program, area: string, version: number, start: number, end: number, limit: number) {
  integer(limit, 1, 200, "review output limit");
  const view = assembleBoard(program, area, version, start, end, [...LANGUAGES]);
  const byReason = new Map<string, number>();
  const display = new Set<string>();
  for (const row of view.unavailable) {
    byReason.set(row.cause, (byReason.get(row.cause) ?? 0) + 1);
    display.add(row.display);
  }
  return { area, version, start, end, displaysAffected: display.size, broken: view.unavailable.length,
    byReason: Object.fromEntries(byReason), alerts: view.issues, items: view.unavailable.slice(0, limit),
    omitted: Math.max(0, view.unavailable.length - limit) };
}

export function routeHistory(program: Program, area: string) {
  id(area);
  const available: Array<{ version: number; state: string; name: string | null; stops: string[]; origins: Proof[] }> = typed(program, area, "route").map(row => ({
    version: row.record.revision, state: "present", name: row.record.name, stops: row.record.stops, origins: origins(row.origins),
  }));
  for (const [key, variants] of program.conflicting) {
    if (key.startsWith(area + "/route/")) {
      available.push({ version: variants[0].record.revision, state: "contested", name: null,
        stops: [], origins: origins(variants.flatMap(row => row.origins)) });
    }
  }
  return available.sort((a, b) => a.version - b.version);
}

export function editorHistory(program: Program, area: string, display: string, language: Locale) {
  id(area);
  id(display);
  return captionHistory(program, area, display).map(row => ({
    version: row.revision, conflict: row.contested,
    review: row.state.find(item => item.locale === language) ?? null,
  }));
}

export function shutdownReport(program: Program, area: string, stop: string, from: number, to: number) {
  id(area);
  id(stop);
  time(from);
  time(to);
  if (to <= from) {
    throw new RangeError("invalid closure period");
  }
  return { area, stop, from, to, notices: closures(program, area, stop, from, to) };
}
