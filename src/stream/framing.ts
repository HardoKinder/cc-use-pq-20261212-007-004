import { createHash } from "node:crypto";

export const FRAME_BUDGET = {
  payload: 65_536,
  bytes: 16 * 1024 * 1024,
  records: 8192,
  issues: 1024,
} as const;

const MARK = 30;
const NEWLINE = 10;
const pipe = 124;

export function hash(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export interface Frame {
  source: string;
  ordinal: number;
  from: number;
  to: number;
  value: unknown;
  payloadHash: string;
}

/** A frame location and digest with the parsed value omitted. */
export type FrameProof = Omit<Frame, "value">;

export interface Issue {
  source: string;
  offset: number;
  kind: "unframed" | "header" | "size" | "body" | "terminator" | "truncated" | "budget";
  reference?: number;
}

/** A digest over an absolute byte range of one source. */
export interface Segment {
  from: number;
  to: number;
  digest: string;
}

/**
 * The resumable state of one material stream.
 *
 * `committed` is the absolute end of the last record that was completely
 * classified, so a checkpoint taken there can never duplicate or split a
 * record that was already accepted. `pendingBytes` describes what follows
 * it: a partial record, half a UTF-8 character, or damaged material.
 */
export interface CursorState {
  source: string;
  /** Absolute end of the bytes read by this scanner. */
  bytes: number;
  /** Absolute end of the last fully classified record. */
  committed: number;
  /** Ordinal of the last start marker before `committed`. */
  committedOrdinal: number;
  /** Ordinal of the last start marker seen, including a partial record. */
  ordinal: number;
  /** Digest of the classified prefix [0, committed). */
  segment: Segment;
  /** Number of bytes after `committed` that this scanner read. */
  pendingBytes: number;
  /** Records accepted by this scanner. */
  witnesses: FrameProof[];
  /** Diagnostics whose position is before `committed`. */
  issues: Issue[];
  totalIssues: number;
}

export interface FrameRead {
  frames: Frame[];
  issues: Issue[];
  totalIssues: number;
  bytes: number;
  cursor?: CursorState;
}

type Stage = "between" | "length" | "payload" | "terminator";

export interface FrameStreamOptions {
  /**
   * "proofs" validates every payload but drops the parsed value. Comparisons
   * never need values, and retaining 16 MiB of parsed JSON would raise peak
   * memory for no benefit.
   */
  retain?: "values" | "proofs";
}

export function encodeFrame(record: unknown) {
  const json = JSON.stringify(record);
  if (typeof json !== "string") {
    throw new RangeError("record needs a JSON payload");
  }
  const body = Buffer.from(json, "utf-8");
  if (body.length === 0 || body.length > FRAME_BUDGET.payload) {
    throw new RangeError("frame body outside budget");
  }
  return Buffer.concat([Buffer.from([MARK]), Buffer.from(body.length + "|"), body, Buffer.from([NEWLINE])]);
}

export class FrameStream {
  private stage: Stage = "between";
  private offset = 0;
  private start = 0;
  private noise = false;
  private limit = false;
  private closed = false;
  private ordinal = 0;
  private haveDigits = 0;
  private length = 0;
  private written = 0;
  private payload: Buffer | null = null;
  private frames: Frame[] = [];
  private witnesses: FrameProof[] = [];
  private issues: Issue[] = [];
  private totalIssues = 0;
  private committed = 0;
  private committedOrdinal = 0;
  private readonly retain: "values" | "proofs";
  /** Hash of every byte fed to this scanner. */
  private live = createHash("sha256");
  /** Hash of every byte up to `committed`, snapshotted at each accepted record. */
  private prefix = createHash("sha256");

  constructor(private readonly source: string, options: FrameStreamOptions = {}) {
    if (!/^[a-z][a-z0-9-]{0,47}$/.test(source)) {
      throw new RangeError("invalid source identifier");
    }
    this.retain = options.retain ?? "values";
  }

  private note(kind: Issue["kind"], offset: number, reference?: number) {
    this.totalIssues++;
    if (this.issues.length < FRAME_BUDGET.issues) {
      this.issues.push({ source: this.source, offset, kind, ...(reference === undefined ? {} : { reference }) });
    }
  }

  /** Make every byte before `at` final and snapshot the prefix digest. */
  private commit(at: number) {
    if (at <= this.committed) {
      return;
    }
    this.committed = at;
    this.committedOrdinal = this.ordinal;
    this.prefix = this.live.copy();
  }

  private marker(at: number) {
    this.ordinal++;
    if (this.ordinal > FRAME_BUDGET.records) {
      this.note("budget", at);
      this.limit = true;
      return;
    }
    this.stage = "length";
    this.start = at;
    this.haveDigits = 0;
    this.length = 0;
    this.written = 0;
    this.payload = null;
    this.noise = false;
  }

  private reject(kind: Issue["kind"], byte: number, position: number) {
    this.note(kind, this.start, this.ordinal);
    this.stage = "between";
    this.payload = null;
    this.noise = true;
    if (byte === MARK) {
      this.marker(position);
    }
  }

  private takeHeader(byte: number, at: number) {
    if (byte === pipe && this.haveDigits > 0 && this.length > 0) {
      this.payload = Buffer.alloc(this.length);
      this.stage = "payload";
    } else if (byte >= 48 && byte <= 57 && this.haveDigits < 6 && (this.haveDigits !== 0 || byte !== 48)) {
      this.length = this.length * 10 + byte - 48;
      this.haveDigits++;
      if (this.length > FRAME_BUDGET.payload) {
        this.reject("size", byte, at);
      }
    } else {
      this.reject("header", byte, at);
    }
  }

  private emit(at: number) {
    const body = this.payload!;
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(body);
      const value: unknown = JSON.parse(text);
      const frame: Frame = { source: this.source, ordinal: this.ordinal, from: this.start, to: at + 1, value, payloadHash: hash(body) };
      this.frames.push(this.retain === "values" ? frame : { ...frame, value: undefined });
      this.witnesses.push({ source: frame.source, ordinal: frame.ordinal, from: frame.from, to: frame.to, payloadHash: frame.payloadHash });
      this.commit(at + 1);
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof SyntaxError)) {
        throw error;
      }
      this.note("body", this.start, this.ordinal);
      this.commit(at + 1);
    }
    this.stage = "between";
    this.noise = false;
    this.payload = null;
  }

  feed(chunk: Uint8Array) {
    if (this.closed) {
      throw new Error("stream already closed");
    }
    const remaining = FRAME_BUDGET.bytes - this.offset;
    const size = Math.min(chunk.byteLength, remaining);
    if (!this.limit) {
      for (let i = 0; i < size;) {
        if (this.limit) {
          break;
        }
        const at = this.offset + i;
        if (this.stage === "payload") {
          const body = this.payload!;
          const used = Math.min(body.length - this.written, size - i);
          const slice = chunk.subarray(i, i + used);
          const invalid = slice.indexOf(MARK);
          if (invalid !== -1) {
            this.live.update(slice.subarray(0, invalid));
            this.reject("truncated", MARK, at + invalid);
            this.live.update(chunk.subarray(i + invalid, i + invalid + 1));
            i += invalid + 1;
            continue;
          }
          this.live.update(slice);
          body.set(slice, this.written);
          this.written += used;
          if (this.written === body.length) {
            this.stage = "terminator";
          }
          i += used;
          continue;
        }
        if (this.stage === "between") {
          const next = chunk.indexOf(MARK, i);
          const end = next === -1 ? size : next;
          if (end > i) {
            this.live.update(chunk.subarray(i, end));
            if (!this.noise) {
              this.note("unframed", at);
              this.noise = true;
            }
            i = end;
          }
          if (i >= size) {
            break;
          }
          this.marker(this.offset + i);
          if (this.limit) {
            break;
          }
          this.live.update(chunk.subarray(i, i + 1));
          i++;
          continue;
        }
        const byte = chunk[i];
        this.live.update(chunk.subarray(i, i + 1));
        i++;
        if (this.stage === "length") {
          this.takeHeader(byte, at);
        } else if (this.stage === "terminator") {
          if (byte === NEWLINE) {
            this.emit(at);
          } else {
            this.reject("terminator", byte, at);
          }
        }
      }
    }
    this.offset += size;
    if (chunk.byteLength > size) {
      this.note("budget", this.offset);
      this.limit = true;
    }
  }

  /** Frames accepted so far. */
  accepted(): Frame[] {
    return this.frames;
  }

  /** Return the continuation state without closing the stream. */
  cursor(): CursorState {
    return {
      source: this.source,
      bytes: this.offset,
      committed: this.committed,
      committedOrdinal: this.committedOrdinal,
      ordinal: this.ordinal,
      segment: { from: 0, to: this.committed, digest: this.prefix.copy().digest("hex") },
      pendingBytes: this.offset - this.committed,
      witnesses: this.witnesses.map(row => ({ ...row })),
      issues: this.issues.filter(row => row.offset < this.committed).map(row => ({ ...row })),
      totalIssues: this.totalIssues,
    };
  }

  /** Close the stream and return what was read. */
  finish(): FrameRead {
    if (this.closed) {
      throw new Error("stream already closed");
    }
    this.closed = true;
    if (this.stage !== "between" && !this.limit) {
      this.note("truncated", this.start, this.ordinal);
    }
    const cursor = this.cursor();
    this.payload = null;
    return { frames: this.frames, issues: this.issues, totalIssues: this.totalIssues, bytes: this.offset, cursor };
  }
}

export function consume(name: string, source: Iterable<Uint8Array>, options: FrameStreamOptions = {}) {
  const reader = new FrameStream(name, options);
  for (const chunk of source) {
    reader.feed(chunk);
  }
  return reader.finish();
}
