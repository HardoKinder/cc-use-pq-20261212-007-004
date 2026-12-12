import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { FRAME_BUDGET, FrameStream, type FrameRead } from "../stream/framing.js";
import { id, integer, InvalidRecord, parseRecord } from "./events.js";
import { openProgram, type Program, type Suspension } from "./intake.js";
import { inspectProgress, progressFrom, type SourceProgress } from "./progress.js";

export interface Material {
  path: string;
  id: string;
}

export function location(raw: string): Material {
  const index = raw.indexOf("=");
  if (index <= 0 || index >= raw.length - 1) {
    throw RangeError("provide source with id=path");
  }
  return { id: id(raw.slice(0, index)), path: raw.slice(index + 1) };
}

type Handle = Awaited<ReturnType<typeof open>>;

async function digestRange(handle: Handle, from: number, to: number) {
  const digest = createHash("sha256");
  const buffer = Buffer.alloc(Math.min(131_072, Math.max(1, to - from)));
  let position = from;
  while (position < to) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, to - position), position);
    if (!bytesRead) {
      return null;
    }
    digest.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return digest.digest("hex");
}

export interface ReadOptions {
  /** "proofs" validates every payload but drops it, keeping comparisons light. */
  retain?: "values" | "proofs";
  /**
   * Replace each raw JSON value with its canonical record as the scan
   * proceeds. The raw object can then be collected immediately instead of
   * waiting for intake, which halves the peak for a full 16 MiB material.
   */
  canonical?: boolean;
}

/** Read one material from its first byte through a scanner. */
export async function readSource(source: Material, chunkSize: number, limit: number, options: ReadOptions = {}) {
  integer(chunkSize, 1, 131_072, "read chunk");
  integer(limit, 0, FRAME_BUDGET.bytes, "read cap");
  const handle = await open(source.path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) {
      throw new RangeError("input stream outside read cap");
    }
    const reader = new FrameStream(source.id, { retain: options.retain ?? "values" });
    const chunk = Buffer.alloc(chunkSize);
    let offset = 0;
    let seen = 0;
    const known = Number(before.size);
    while (offset < known) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, known - offset), offset);
      if (!bytesRead) {
        throw new RangeError("source shortened while scanning");
      }
      reader.feed(chunk.subarray(0, bytesRead));
      offset += bytesRead;
      if (options.canonical) {
        const frames = reader.accepted() as { value: unknown }[];
        for (; seen < frames.length; seen++) {
          try {
            frames[seen].value = parseRecord(frames[seen].value);
          } catch (error) {
            if (!(error instanceof RangeError)) {
              throw error;
            }
            // Keep only the diagnosis, not the raw payload that produced it.
            frames[seen].value = new InvalidRecord(error.message);
          }
        }
      }
    }
    const last = await handle.stat({ bigint: true });
    if (last.size !== before.size || last.mtimeNs !== before.mtimeNs || last.ctimeNs !== before.ctimeNs) {
      throw new RangeError("source changed while scanning");
    }
    return { id: source.id, data: reader.finish() };
  } finally {
    await handle.close();
  }
}

export async function streamFiles(args: string[], chunkSize: number) {
  if (!args.length || args.length > 32) {
    throw new RangeError("provide one through 32 streams");
  }
  const sources = args.map(location);
  if (new Set(sources.map(row => row.id)).size !== sources.length) {
    throw new RangeError("source identifier must be unique");
  }
  const received = [];
  let available = FRAME_BUDGET.bytes;
  for (const source of sources) {
    const data = await readSource(source, chunkSize, available);
    available -= data.data.bytes;
    received.push(data);
  }
  return openProgram(received);
}

export type CheckpointVerdict =
  | { state: "confirmed"; resume: number; discarded: null }
  | { state: "incomplete"; resume: number; reason: string; discarded: { from: number; to: number } }
  | { state: "changed"; resume: number; reason: string; discarded: { from: number; to: number } };

/**
 * Check a saved position against the material that is about to be read again.
 *
 * The saved prefix covers [0, resume), so it can be verified only while the
 * material still has that many bytes. A shorter file is reported as an
 * incomplete resume point rather than treated as a match, and the discarded
 * range names only the bytes whose evidence can no longer be checked.
 */
export async function verifyCheckpoint(material: Material, saved: SourceProgress, limit: number): Promise<CheckpointVerdict> {
  const handle = await open(material.path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      return { state: "incomplete", resume: saved.resume, reason: "material is not a regular file",
        discarded: { from: 0, to: saved.resume } };
    }
    if (stat.size > BigInt(limit)) {
      return { state: "incomplete", resume: saved.resume, reason: "material is outside the read cap",
        discarded: { from: 0, to: saved.resume } };
    }
    const size = Number(stat.size);
    if (size < saved.resume) {
      return { state: "incomplete", resume: saved.resume, reason: "saved position is beyond the material",
        discarded: { from: size, to: saved.resume } };
    }
    const prefix = await digestRange(handle, 0, saved.resume);
    if (prefix === null) {
      return { state: "incomplete", resume: saved.resume, reason: "material shortened while verifying",
        discarded: { from: 0, to: saved.resume } };
    }
    if (prefix !== saved.prefix) {
      return { state: "changed", resume: saved.resume, reason: "saved prefix does not match the material",
        discarded: { from: 0, to: saved.resume } };
    }
    return { state: "confirmed", resume: saved.resume, discarded: null };
  } finally {
    await handle.close();
  }
}

export interface Attestation {
  source: string;
  confirmed: number;
  changed: number;
  missing: number;
  /** Oldest range whose earlier evidence is no longer backed by the bytes, or null. */
  from: number | null;
  /** End of the farthest range whose evidence changed, or null when all are stable. */
  to: number | null;
}

/**
 * Compare a saved witness list with the records the material yields now.
 * Confirmed witnesses mean a repeated segment produced exactly the same
 * provenance, so receipts that were already issued keep their basis.
 */
export function attest(source: string, saved: SourceProgress,
  current: readonly { source: string; ordinal: number; from: number; to: number; payloadHash: string }[]): Attestation {
  const found = new Map(current.map(row => [row.ordinal, row]));
  let confirmed = 0;
  let changed = 0;
  let missing = 0;
  let low = Number.POSITIVE_INFINITY;
  let high = 0;
  for (const prior of saved.witnesses) {
    const now = found.get(prior.ordinal);
    const same = now && now.source === prior.source && now.from === prior.from && now.to === prior.to
      && now.payloadHash === prior.payloadHash;
    if (same) {
      confirmed++;
      continue;
    }
    if (now) {
      changed++;
    } else {
      missing++;
    }
    low = Math.min(low, prior.from);
    high = Math.max(high, prior.to);
  }
  return { source, confirmed, changed, missing,
    from: Number.isFinite(low) ? low : null, to: high > 0 ? high : null };
}

export interface ScanReport {
  program: Program;
  progress: SourceProgress[];
  materials: { id: string; bytes: number; records: number; pending: number }[];
}

/**
 * Read a fresh intake and capture a resumable position for every source.
 * The position is taken at the last complete record, so a tail that holds
 * half of a record (or half of a UTF-8 character) is read again later.
 */
export async function scanFiles(args: string[], chunkSize: number): Promise<ScanReport> {
  if (!args.length || args.length > 32) {
    throw new RangeError("provide one through 32 streams");
  }
  integer(chunkSize, 1, 131_072, "read chunk");
  const materials = args.map(location);
  const counts = new Map<string, number>();
  for (const material of materials) {
    counts.set(material.id, (counts.get(material.id) ?? 0) + 1);
  }
  const received: { id: string; data: FrameRead }[] = [];
  const progress: SourceProgress[] = [];
  const reports: ScanReport["materials"] = [];
  let available = FRAME_BUDGET.bytes;
  for (const material of materials) {
    if ((counts.get(material.id) ?? 0) > 1) {
      throw new RangeError("source identifier must be unique");
    }
    const read = await readSource(material, chunkSize, available, { canonical: true });
    available -= read.data.bytes;
    received.push(read);
    const cursor = read.data.cursor!;
    progress.push(progressFrom(cursor));
    reports.push({ id: material.id, bytes: read.data.bytes, records: cursor.witnesses.length,
      pending: cursor.pendingBytes });
  }
  const program = openProgram(received);
  // Intake consumed the payloads; the frame shells are no longer needed.
  for (const row of received) {
    row.data.frames = [];
  }
  return { program, progress, materials: reports };
}

export interface ResumeReport {
  program: Program;
  /** Fresh positions for sources whose material was fully read. */
  progress: SourceProgress[];
  /** Ranges that could not be continued or attributed to one material. */
  suspended: Suspension[];
  /** Whether each saved witness is still backed by the same bytes. */
  attestations: Attestation[];
  /** How each supplied material was treated. */
  materials: { id: string; bytes: number; records: number; checkpoint: string }[];
  /** Saved positions that were confirmed, keyed by source. */
  confirmed: SourceProgress[];
  /**
   * "invalid" means the saved document failed its own fingerprint check. No
   * source is suspended in that case: the untrusted positions are discarded
   * and every material is read from its origin, so the receipt is still the
   * one a full read produces.
   */
  progressState: "valid" | "invalid";
  note?: string;
}

/**
 * Continue a saved intake from its original material.
 *
 * The material is read from its first byte so that every record keeps the
 * absolute positions it had before. A saved position is a claim to check,
 * not a shortcut: a matching prefix proves that replayed records still carry
 * the provenance old receipts cite, while a position that no longer fits
 * suspends only its own range. Byte-identical records that a repeated
 * segment produces are counted once, so no new witness is invented.
 */
export async function resumeFiles(args: string[], chunkSize: number, raw: unknown): Promise<ResumeReport> {
  if (!args.length || args.length > 32) {
    throw new RangeError("provide one through 32 streams");
  }
  integer(chunkSize, 1, 131_072, "read chunk");
  const materials = args.map(location);
  const parsed = inspectProgress(raw);
  const savedRows = parsed.state === "valid" ? parsed.document.sources : [];
  const suspended: Suspension[] = [];
  const bySource = new Map(savedRows.map(row => [row.source, row]));
  const counts = new Map<string, number>();
  for (const material of materials) {
    counts.set(material.id, (counts.get(material.id) ?? 0) + 1);
  }
  const attestations: Attestation[] = [];
  const reports: ResumeReport["materials"] = [];
  const confirmed: SourceProgress[] = [];
  const received: { id: string; data: FrameRead }[] = [];
  const actuallyRead = new Set<string>();
  let available = FRAME_BUDGET.bytes;
  const visited = new Set<string>();
  for (const material of materials) {
    if (visited.has(material.id)) {
      continue;
    }
    visited.add(material.id);
    if ((counts.get(material.id) ?? 0) > 1) {
      suspended.push({ source: material.id, from: 0, to: null, reason: "shared source name" });
      // Keep a profile so the report shows the source was seen but held,
      // not that it silently vanished.
      received.push({ id: material.id, data: { frames: [], issues: [], totalIssues: 0, bytes: 0 } });
      continue;
    }
    const checkpoint = bySource.get(material.id);
    const size = await fileSize(material);
    if (size !== null && size > available) {
      // The 16 MiB intake ceiling is global; the material that no longer
      // fits is held on its own rather than aborting every source.
      suspended.push({ source: material.id, from: available, to: size,
        reason: "material exceeds the remaining input budget" });
      received.push({ id: material.id, data: { frames: [], issues: [], totalIssues: 0, bytes: 0 } });
      continue;
    }
    const verdict = checkpoint ? await verifyCheckpoint(material, checkpoint, available) : null;
    const read = await readSource(material, chunkSize, available, { canonical: true });
    actuallyRead.add(material.id);
    if (verdict && verdict.state !== "confirmed") {
      // Only the range that no longer matches is held; the rest of the
      // material still contributes records to the receipt.
      suspended.push({ source: material.id, from: verdict.discarded.from, to: verdict.discarded.to,
        reason: verdict.reason });
    }
    available -= read.data.bytes;
    received.push(read);
    reports.push({ id: material.id, bytes: read.data.bytes, records: read.data.cursor?.witnesses.length ?? 0,
      checkpoint: verdict?.state ?? "none" });
    if (checkpoint) {
      attestations.push(attest(material.id, checkpoint, read.data.cursor?.witnesses ?? []));
      if (verdict?.state === "confirmed") {
        confirmed.push(checkpoint);
      }
    }
  }
  for (const row of bySource.values()) {
    if (!visited.has(row.source)) {
      suspended.push({ source: row.source, from: row.resume, to: row.bytes, reason: "saved source is not supplied" });
    }
  }
  const program = openProgram(received, suspended);
  for (const row of received) {
    row.data.frames = [];
  }
  // A fresh position is offered for every material that was actually read,
  // including ones whose old saved position had to be set aside: the new
  // position is the verified one.
  const progress = received
    .filter(row => actuallyRead.has(row.id))
    .map(row => progressFrom(row.data.cursor!));
  return { program, progress, suspended, attestations, materials: reports, confirmed,
    progressState: parsed.state === "valid" ? "valid" : "invalid",
    ...(parsed.state === "invalid" ? { note: "saved progress does not verify; materials were read from their origins" } : {}) };
}

async function fileSize(material: Material) {
  const handle = await open(material.path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat({ bigint: true });
    return stat.isFile() ? Number(stat.size) : null;
  } finally {
    await handle.close();
  }
}

export async function readDocument(path: string, capacity: number) {
  integer(capacity, 1, 8 * 1024 * 1024, "document size limit");
  if (!path) {
    throw new RangeError("document path required");
  }
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await fd.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(capacity)) {
      throw new RangeError("document outside read cap");
    }
    const raw = Buffer.alloc(Number(before.size));
    let position = 0;
    while (position < raw.length) {
      const { bytesRead } = await fd.read(raw, position, raw.length - position, position);
      if (!bytesRead) {
        throw new RangeError("document truncated");
      }
      position += bytesRead;
    }
    const last = await fd.stat({ bigint: true });
    if (last.size !== before.size || last.mtimeNs !== before.mtimeNs || last.ctimeNs !== before.ctimeNs) {
      throw new RangeError("document changed");
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)) as unknown;
  } finally {
    await fd.close();
  }
}
