import { id, integer, time, type Locale, type Proof } from "../program/events.js";
import { origins, type Program, typed } from "../program/intake.js";
import { assembleBoard } from "./boards.js";

interface WindowState {
  from: number;
  until: number;
  open: { slot: string; stop: string; language: Locale; fallback: boolean }[];
  held: { slot: string; reason: string }[];
  evidence: Proof[];
}

function builtBoundaries(program: Program, area: string, low: number, high: number) {
  const points = new Set<number>([low, high]);
  const consider = (start: number, end: number) => {
    if (start < high && end > low) {
      points.add(Math.max(low, start));
      points.add(Math.min(high, end));
    }
  };
  for (const item of typed(program, area, "event")) {
    consider(item.record.start, item.record.end);
  }
  for (const item of typed(program, area, "closure")) {
    consider(item.record.start, item.record.end);
  }
  for (const options of program.conflicting.values()) {
    for (const { record } of options) {
      if (record.area === area && (record.kind === "event" || record.kind === "closure")) {
        consider(record.start, record.end);
      }
    }
  }
  if (points.size > 200) {
    throw new RangeError("too many distinct schedule boundaries");
  }
  return Array.from(points).sort((a, b) => a - b);
}

function same(a: WindowState, b: WindowState) {
  return JSON.stringify(a.open) === JSON.stringify(b.open)
    && JSON.stringify(a.held) === JSON.stringify(b.held) && JSON.stringify(a.evidence) === JSON.stringify(b.evidence);
}

export function walkSchedule(program: Program, area: string, version: number, from: number, to: number, lang: Locale, limit: number) {
  id(area);
  time(from);
  integer(to, from + 1, 43200, "schedule end");
  integer(limit, 1, 200, "window cap");
  const times = builtBoundaries(program, area, from, to);
  const output: WindowState[] = [];
  const total = { openMinutes: 0, heldMinutes: 0, quietMinutes: 0, unavailableMinutes: 0 };
  for (let i = 1; i < times.length; i++) {
    const frame = assembleBoard(program, area, version, times[i - 1], times[i], [lang]);
    const span: WindowState = {
      from: times[i - 1], until: times[i],
      open: frame.notices.map(row => ({ slot: row.display, stop: row.stop, language: row.language, fallback: row.fallback })),
      held: frame.unavailable.map(row => ({ slot: row.display, reason: row.cause })),
      evidence: origins([...frame.notices.flatMap(row => row.witnesses), ...frame.unavailable.flatMap(row => row.proofs)]),
    };
    const category = frame.issues.length ? "unavailableMinutes" : span.held.length ? "heldMinutes"
      : span.open.length ? "openMinutes" : "quietMinutes";
    total[category] += span.until - span.from;
    const previous = output.at(-1);
    if (previous && same(previous, span)) {
      previous.until = span.until;
    } else {
      output.push(span);
    }
  }
  return { area, version, lang, from, to, totals: total, spans: output.slice(0, limit), omitted: Math.max(0, output.length - limit) };
}

export function stopSummary(program: Program, area: string, version: number, from: number, to: number, lang: Locale) {
  const data = walkSchedule(program, area, version, from, to, lang, 200);
  const stops = new Map<string, { liveMinutes: number; fallbackMinutes: number; notices: Set<string>; proofs: Proof[] }>();
  for (const span of data.spans) {
    const byStop = new Map<string, WindowState["open"]>();
    for (const row of span.open) {
      const found = byStop.get(row.stop) ?? [];
      found.push(row);
      byStop.set(row.stop, found);
    }
    for (const [name, rows] of byStop) {
      let statistics = stops.get(name);
      if (!statistics) {
        statistics = { liveMinutes: 0, fallbackMinutes: 0, notices: new Set(), proofs: [] };
        stops.set(name, statistics);
      }
      const minutes = span.until - span.from;
      statistics.liveMinutes += minutes;
      if (rows.some(row => row.fallback)) {
        statistics.fallbackMinutes += minutes;
      }
      for (const row of rows) {
        statistics.notices.add(row.slot);
      }
      statistics.proofs.push(...span.evidence);
    }
  }
  return { area, version, lang, stopped: data.totals.heldMinutes, quiet: data.totals.quietMinutes,
    stops: Array.from(stops).sort(([a], [b]) => a.localeCompare(b, "en")).map(([stop, statistics]) => ({
      stop, ...statistics, notices: Array.from(statistics.notices).sort(), proofs: origins(statistics.proofs),
    })) };
}
