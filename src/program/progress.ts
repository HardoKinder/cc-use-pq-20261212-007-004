import { hash, type FrameProof, type Issue } from "../stream/framing.js";

export const PROGRESS_VERSION = "intake-progress/1";

/**
 * One saved intake position.
 *
 * `resume` is the first byte that was not part of an accepted record and
 * `prefix` fingerprints every byte before it. The `witnesses` list records
 * the exact provenance that was already handed out, so a recovery can show
 * that repeated material did not change the evidence behind old receipts
 * instead of trusting a bare offset that a half-written tail would shift.
 */
export interface SourceProgress {
  source: string;
  /** Size of the material when the position was taken. */
  bytes: number;
  /** Absolute offset just after the last accepted record. */
  resume: number;
  /** Ordinal of the last start marker before `resume`. */
  ordinal: number;
  /** SHA-256 of bytes [0, resume). */
  prefix: string;
  /** Number of records accepted before `resume`. */
  records: number;
  /** Provenance of every accepted record, in ordinal order. */
  witnesses: FrameProof[];
  /** Diagnostics recorded before `resume`. */
  issues: Issue[];
  /** Total diagnostics, including any beyond the stored window. */
  totalIssues: number;
}

export interface ProgressDocument {
  type: typeof PROGRESS_VERSION;
  sources: SourceProgress[];
  digest: string;
}

export type ProgressInspection =
  | { state: "valid"; document: ProgressDocument }
  | { state: "invalid"; reason: string; source: string | null };

const FIELDS = ["source", "bytes", "resume", "ordinal", "prefix", "records", "witnesses", "issues", "totalIssues"] as const;

function canonical(row: SourceProgress) {
  return {
    source: row.source,
    bytes: row.bytes,
    resume: row.resume,
    ordinal: row.ordinal,
    prefix: row.prefix,
    records: row.records,
    witnesses: row.witnesses.map(proof => ({
      source: proof.source, ordinal: proof.ordinal, from: proof.from, to: proof.to, payloadHash: proof.payloadHash,
    })),
    issues: row.issues.map(note => ({ source: note.source, offset: note.offset, kind: note.kind,
      ...(note.reference === undefined ? {} : { reference: note.reference }) })),
    totalIssues: row.totalIssues,
  };
}

function body(entries: readonly SourceProgress[]) {
  return {
    type: PROGRESS_VERSION as typeof PROGRESS_VERSION,
    sources: entries.map(canonical).sort((a, b) => a.source.localeCompare(b.source, "en")),
  };
}

/** Collapse entries for one source, keeping the first: a position is per source. */
function unique(entries: readonly SourceProgress[]) {
  const seen = new Set<string>();
  return entries.filter(entry => {
    if (seen.has(entry.source)) {
      return false;
    }
    seen.add(entry.source);
    return true;
  });
}

export function sealProgress(entries: readonly SourceProgress[]): ProgressDocument {
  const document = body(unique(entries));
  return { ...document, digest: hash(Buffer.from(JSON.stringify(document), "utf-8")) };
}

function proof(raw: unknown, source: string): FrameProof {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RangeError("invalid progress witness");
  }
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).length !== 5
      || !["source", "ordinal", "from", "to", "payloadHash"].every(key => Object.hasOwn(row, key))) {
    throw new RangeError("invalid progress witness");
  }
  if (row.source !== source) {
    throw new RangeError("progress witness belongs to another source");
  }
  const ordinal = row.ordinal;
  const from = row.from;
  const to = row.to;
  if (typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > 8192
      || typeof from !== "number" || !Number.isSafeInteger(from) || from < 0
      || typeof to !== "number" || !Number.isSafeInteger(to) || to <= from
      || typeof row.payloadHash !== "string" || !/^[a-f0-9]{64}$/.test(row.payloadHash)) {
    throw new RangeError("invalid progress witness");
  }
  return { source, ordinal, from, to, payloadHash: row.payloadHash };
}

function note(raw: unknown, source: string): Issue {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RangeError("invalid progress diagnostic");
  }
  const row = raw as Record<string, unknown>;
  const keys = Object.keys(row);
  if (keys.length < 3 || keys.length > 4 || !Object.hasOwn(row, "source") || !Object.hasOwn(row, "offset")
      || !Object.hasOwn(row, "kind")) {
    throw new RangeError("invalid progress diagnostic");
  }
  if (row.source !== source || typeof row.offset !== "number" || !Number.isSafeInteger(row.offset) || row.offset < 0
      || typeof row.kind !== "string") {
    throw new RangeError("invalid progress diagnostic");
  }
  const kind = row.kind as Issue["kind"];
  if (!["unframed", "header", "size", "body", "terminator", "truncated", "budget", "resume"].includes(kind)) {
    throw new RangeError("invalid progress diagnostic");
  }
  if (Object.hasOwn(row, "reference")
      && (typeof row.reference !== "number" || !Number.isSafeInteger(row.reference) || row.reference < 1)) {
    throw new RangeError("invalid progress diagnostic");
  }
  return { source, offset: row.offset, kind,
    ...(Object.hasOwn(row, "reference") ? { reference: row.reference as number } : {}) };
}

function entry(raw: unknown): SourceProgress {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RangeError("invalid progress entry shape");
  }
  const row = raw as Record<string, unknown>;
  if (Object.keys(row).length !== FIELDS.length || !FIELDS.every(key => Object.hasOwn(row, key))) {
    throw new RangeError("invalid progress entry shape");
  }
  const source = row.source;
  if (typeof source !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(source)) {
    throw new RangeError("invalid progress source");
  }
  const bytes = row.bytes;
  const resume = row.resume;
  const ordinal = row.ordinal;
  const records = row.records;
  if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > 16 * 1024 * 1024
      || typeof resume !== "number" || !Number.isSafeInteger(resume) || resume < 0 || resume > bytes
      || typeof ordinal !== "number" || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 8192
      || typeof records !== "number" || !Number.isSafeInteger(records) || records < 0 || records > 8192) {
    throw new RangeError("invalid progress entry");
  }
  if (typeof row.prefix !== "string" || !/^[a-f0-9]{64}$/.test(row.prefix)) {
    throw new RangeError("invalid progress fingerprint");
  }
  if (!Array.isArray(row.witnesses) || row.witnesses.length > 8192
      || !Array.isArray(row.issues) || row.issues.length > 1024) {
    throw new RangeError("invalid progress entry");
  }
  const witnesses = row.witnesses.map(value => proof(value, source));
  if (witnesses.some((value, index) => index > 0 && value.ordinal <= witnesses[index - 1].ordinal)
      || witnesses.some(value => value.to > resume)
      || witnesses.length !== records) {
    throw new RangeError("progress witnesses do not match the recorded position");
  }
  const issues = row.issues.map(value => note(value, source));
  const totalIssues = row.totalIssues;
  if (typeof totalIssues !== "number" || !Number.isSafeInteger(totalIssues) || totalIssues < issues.length) {
    throw new RangeError("invalid progress entry");
  }
  return { source, bytes, resume, ordinal, prefix: row.prefix, records, witnesses, issues, totalIssues };
}

/** Verify a saved progress document as a whole; throws on any defect. */
export function readProgress(raw: unknown): ProgressDocument {
  const result = inspectProgress(raw);
  if (result.state === "invalid") {
    throw new RangeError(result.reason);
  }
  return result.document;
}

/**
 * Verify a saved progress document. A damaged entry suspends only its own
 * source, so the reason names that source; a document whose fingerprint does
 * not match cannot be trusted at all and names none.
 */
export function inspectProgress(raw: unknown): ProgressInspection {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { state: "invalid", reason: "invalid progress document", source: null };
  }
  const outer = raw as Record<string, unknown>;
  if (Object.keys(outer).length !== 3 || !Object.hasOwn(outer, "type")
      || !Object.hasOwn(outer, "sources") || !Object.hasOwn(outer, "digest")) {
    return { state: "invalid", reason: "invalid progress document shape", source: null };
  }
  if (outer.type !== PROGRESS_VERSION || !Array.isArray(outer.sources) || outer.sources.length > 32) {
    return { state: "invalid", reason: "unsupported progress document", source: null };
  }
  if (typeof outer.digest !== "string" || !/^[a-f0-9]{64}$/.test(outer.digest)) {
    return { state: "invalid", reason: "invalid progress digest", source: null };
  }
  const entries: SourceProgress[] = [];
  const seen = new Set<string>();
  for (const value of outer.sources) {
    let parsed: SourceProgress;
    try {
      parsed = entry(value);
    } catch (error) {
      const label = value && typeof value === "object" && !Array.isArray(value)
        && typeof (value as Record<string, unknown>).source === "string"
        ? (value as Record<string, unknown>).source as string : null;
      return { state: "invalid", reason: error instanceof RangeError ? error.message : "invalid progress entry", source: label };
    }
    if (seen.has(parsed.source)) {
      return { state: "invalid", reason: "progress source appears twice", source: parsed.source };
    }
    seen.add(parsed.source);
    entries.push(parsed);
  }
  if (hash(Buffer.from(JSON.stringify(body(entries)), "utf-8")) !== outer.digest) {
    return { state: "invalid", reason: "progress fingerprint does not verify", source: null };
  }
  return { state: "valid", document: { ...body(entries), digest: outer.digest } };
}

/** Capture the current position of a scanner that started at byte zero. */
export function progressFrom(cursor: {
  source: string; bytes: number; committed: number; committedOrdinal: number;
  segment: { from: number; to: number; digest: string }; witnesses: FrameProof[];
  issues: Issue[]; totalIssues: number;
}): SourceProgress {
  if (cursor.segment.from !== 0) {
    throw new RangeError("progress needs a stream scanned from its origin");
  }
  return {
    source: cursor.source,
    bytes: cursor.bytes,
    resume: cursor.committed,
    ordinal: cursor.committedOrdinal,
    prefix: cursor.segment.digest,
    records: cursor.witnesses.length,
    // The cursor is finished at this point, so sharing its arrays avoids a
    // second copy of every witness on a full-size material.
    witnesses: cursor.witnesses as FrameProof[],
    issues: cursor.issues as Issue[],
    totalIssues: cursor.totalIssues,
  };
}
