import { FRAME_BUDGET, type FrameRead } from "../stream/framing.js";
import { id, parseRecord, recordKey, type Item, type ProgrammeRecord, type Proof } from "./events.js";

export interface Program {
  sources: { id: string; bytes: number; malformed: number; typed: number }[];
  accepted: Map<string, Item>;
  conflicting: Map<string, Item[]>;
  areas: Map<string, Item[]>;
  notes: { source: string; ordinal?: number; offset: number; kind: string }[];
  totalNotes: number;
}

export function orderProof(a: Proof, b: Proof) {
  return a.source.localeCompare(b.source, "en") || a.ordinal - b.ordinal;
}
export function origins(rows: Proof[]) {
  return Array.from(new Map(rows.map(row => [row.source + "/" + row.ordinal, row])).values()).sort(orderProof);
}

export function openProgram(sources: { id: string; data: FrameRead }[]): Program {
  if (sources.length > 32 || sources.reduce((sum, row) => sum + row.data.bytes, 0) > FRAME_BUDGET.bytes * 2) {
    throw new RangeError("intake source budget exceeded");
  }
  const seen = new Set<string>();
  const report: Program = { sources: [], accepted: new Map(), conflicting: new Map(), areas: new Map(), notes: [], totalNotes: 0 };
  const variants = new Map<string, Item[]>();
  let count = 0;
  for (const source of sources.toSorted((a, b) => a.id.localeCompare(b.id, "en"))) {
    id(source.id);
    if (seen.has(source.id)) {
      throw new RangeError("source tag appears twice");
    }
    seen.add(source.id);
    report.totalNotes += source.data.totalIssues;
    for (const note of source.data.issues) {
      if (report.notes.length < 1024) {
        report.notes.push({ source: source.id, offset: note.offset, kind: note.kind,
          ...(note.reference ? { ordinal: note.reference } : {}) });
      }
    }
    const profile = { id: source.id, malformed: source.data.totalIssues, bytes: source.data.bytes, typed: 0 };
    report.sources.push(profile);
    for (const frame of source.data.frames) {
      if (frame.source !== source.id) {
        throw new RangeError("mismatched source tag");
      }
      count++;
      if (count > 25_000) {
        throw new RangeError("typed record budget exceeded");
      }
      const { value, ...proof } = frame;
      try {
        const record = parseRecord(value);
        const key = recordKey(record);
        const matches = variants.get(key) ?? [];
        const equal = matches.find(row => JSON.stringify(row.record) === JSON.stringify(record));
        if (equal) {
          equal.origins.push(proof);
        } else {
          matches.push({ record, origins: [proof] });
        }
        variants.set(key, matches);
        profile.typed++;
      } catch (error) {
        if (!(error instanceof RangeError)) {
          throw error;
        }
        report.totalNotes++;
        if (report.notes.length < 1024) {
          report.notes.push({ source: source.id, ordinal: frame.ordinal, offset: frame.from, kind: error.message });
        }
      }
    }
  }
  for (const [key, rows] of variants) {
    if (rows.length > 1) {
      report.conflicting.set(key, rows);
      continue;
    }
    const item = rows[0];
    report.accepted.set(key, item);
    const found = report.areas.get(item.record.area) ?? [];
    found.push(item);
    report.areas.set(item.record.area, found);
  }
  return report;
}

export function typed<K extends ProgrammeRecord["kind"]>(input: Program, area: string, kind: K) {
  return (input.areas.get(area) ?? []).filter((item): item is Item<Extract<ProgrammeRecord, { kind: K }>> =>
    item.record.kind === kind);
}

export function inventory(program: Program) {
  return { sources: program.sources, accepted: program.accepted.size,
    controversial: Array.from(program.conflicting.keys()).sort(), totalNotes: program.totalNotes, notes: program.notes };
}
