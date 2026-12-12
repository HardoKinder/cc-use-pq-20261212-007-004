import { FRAME_BUDGET, type FrameRead } from "../stream/framing.js";
import { id, InvalidRecord, parseRecord, recordKey, type Item, type ProgrammeRecord, type Proof } from "./events.js";

/** A range that could not be attributed or continued. */
export interface Suspension {
  source: string;
  from: number;
  to: number | null;
  reason: string;
}

export interface Program {
  sources: { id: string; bytes: number; malformed: number; typed: number }[];
  accepted: Map<string, Item>;
  conflicting: Map<string, Item[]>;
  areas: Map<string, Item[]>;
  notes: { source: string; ordinal?: number; offset: number; kind: string }[];
  totalNotes: number;
  /** Byte-identical records that were replayed within one source. */
  duplicates: number;
  /** Ranges that were held back for a scoped reason. */
  suspended: Suspension[];
}

export function orderProof(a: Proof, b: Proof) {
  return a.source.localeCompare(b.source, "en") || a.ordinal - b.ordinal;
}
export function origins(rows: Proof[]) {
  return Array.from(new Map(rows.map(row => [row.source + "/" + row.ordinal, row])).values()).sort(orderProof);
}

export function openProgram(sources: { id: string; data: FrameRead }[], suspended: Suspension[] = []): Program {
  if (sources.length > 32) {
    throw new RangeError("intake source budget exceeded");
  }
  const total = sources.reduce((sum, row) => sum + row.data.bytes, 0);
  if (total > FRAME_BUDGET.bytes) {
    throw new RangeError("intake source budget exceeded");
  }
  const seen = new Set<string>();
  const report: Program = { sources: [], accepted: new Map(), conflicting: new Map(), areas: new Map(), notes: [], totalNotes: 0, duplicates: 0, suspended: suspended.slice() };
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
    const holds = suspended.filter(row => row.source === source.id);
    const profile = { id: source.id, malformed: source.data.totalIssues, bytes: source.data.bytes, typed: 0,
      ...(holds.length ? { suspended: holds.length } : {}) };
    report.sources.push(profile);
    // A replayed segment repeats the same payload bytes at a later ordinal.
    // Recording it again would invent a second witness and change receipts
    // that were already issued, so the first occurrence stays authoritative.
    const payloads = new Set<string>();
    for (const frame of source.data.frames) {
      if (frame.source !== source.id) {
        throw new RangeError("mismatched source tag");
      }
      if (payloads.has(frame.payloadHash)) {
        report.duplicates++;
        continue;
      }
      payloads.add(frame.payloadHash);
      count++;
      if (count > 25_000) {
        throw new RangeError("typed record budget exceeded");
      }
      const { value, ...proof } = frame;
      try {
        if (value instanceof InvalidRecord) {
          throw value;
        }
        const record = parseRecord(value);
        // The parsed record replaces the raw JSON value; releasing it here
        // keeps a full 16 MiB intake from holding two copies of every record.
        (frame as { value?: unknown }).value = undefined;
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
        (frame as { value?: unknown }).value = undefined;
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
    controversial: Array.from(program.conflicting.keys()).sort(), totalNotes: program.totalNotes,
    duplicates: program.duplicates, notes: program.notes };
}
