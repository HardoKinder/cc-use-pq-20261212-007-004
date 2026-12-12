import { id, integer, recordKey, type ProgrammeRecord } from "./events.js";
import { origins, type Program } from "./intake.js";

export function issueWindow(input: Program, source: string, from: number, limit: number) {
  id(source);
  integer(from, 0, 16 * 1024 * 1024, "offset");
  integer(limit, 1, 200, "diagnostic cap");
  const found = input.sources.find(item => item.id === source);
  if (!found) {
    return { source, known: false as const, entries: [], total: 0 };
  }
  const entries = input.notes.filter(item => item.source === source && item.offset >= from)
    .sort((a, b) => a.offset - b.offset || (a.ordinal ?? 0) - (b.ordinal ?? 0));
  return { source, known: true as const, entries: entries.slice(0, limit), available: entries.length,
    omitted: Math.max(0, entries.length - limit), typed: found.typed, bytes: found.bytes,
    intakeNotesTruncated: input.totalNotes > input.notes.length };
}

type Category = ProgrammeRecord["kind"];
const categories: readonly Category[] = ["route", "event", "caption", "review", "closure"];

export function areaLedger(input: Program, area: string, type: Category | "all", cap: number) {
  id(area);
  integer(cap, 1, 200, "ledger capacity");
  if (type !== "all" && !categories.includes(type)) {
    throw new RangeError("unsupported ledger category");
  }
  const rows = [];
  const prefix = area + "/";
  const listed = Array.from(input.accepted).filter(([key, value]) => key.startsWith(prefix) && (type === "all" || value.record.kind === type));
  const contested = Array.from(input.conflicting).filter(([key, variants]) =>
    key.startsWith(prefix) && (type === "all" || variants.some(item => item.record.kind === type)));
  const keys = new Set([...listed.map(([key]) => key), ...contested.map(([key]) => key)]);
  for (const key of Array.from(keys).sort().slice(0, cap)) {
    const accepted = input.accepted.get(key);
    const competing = input.conflicting.get(key) ?? [];
    rows.push({ key, accepted: accepted?.record ?? null, candidates: competing.map(row => row.record),
      witnesses: origins([...(accepted?.origins ?? []), ...competing.flatMap(item => item.origins)]) });
  }
  return { area, type, accepted: listed.length, contested: contested.length, omitted: keys.size - rows.length, rows };
}

export function compareSources(a: Program, b: Program, area: string, limit: number) {
  id(area);
  integer(limit, 1, 200, "audit limit");
  const prefix = area + "/";
  const records = new Set([...a.accepted.keys(), ...b.accepted.keys(), ...a.conflicting.keys(), ...b.conflicting.keys()]);
  const codes = new Map<string, number>();
  const rows = [];
  let changes = 0;
  for (const id of Array.from(records).filter(key => key.startsWith(prefix)).sort()) {
    const left = a.accepted.get(id);
    const right = b.accepted.get(id);
    const leftConflicts = a.conflicting.get(id) ?? [];
    const rightConflicts = b.conflicting.get(id) ?? [];
    if (JSON.stringify(left) === JSON.stringify(right) && JSON.stringify(leftConflicts) === JSON.stringify(rightConflicts)) {
      continue;
    }
    // Same content at a different place or source is a provenance change,
    // not a different record: the public meaning is identical and only the
    // evidence that backs it moved.
    const category = !!rightConflicts.length ? "now-contested" : !!leftConflicts.length ? "previously-contested"
      : !right ? "missing" : !left ? "new" : JSON.stringify(left.record) === JSON.stringify(right.record) ? "different-source" : "different-value";
    codes.set(category, (codes.get(category) ?? 0) + 1);
    changes++;
    if (rows.length < limit) {
      rows.push({ id, category, previous: left?.record ?? null,
        current: right?.record ?? null, rivalCount: rightConflicts.length,
        previousProofs: origins([...(left?.origins ?? []), ...leftConflicts.flatMap(row => row.origins)]),
        currentProofs: origins([...(right?.origins ?? []), ...rightConflicts.flatMap(row => row.origins)]) });
    }
  }
  return { area, changes, groups: Object.fromEntries(codes), omitted: changes - rows.length, rows };
}
