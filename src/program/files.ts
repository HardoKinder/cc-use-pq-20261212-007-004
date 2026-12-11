import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { FRAME_BUDGET, FrameStream } from "../stream/framing.js";
import { id, integer } from "./events.js";
import { openProgram } from "./intake.js";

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

export async function readSource(source: Material, chunkSize: number, limit: number) {
  integer(chunkSize, 1, 131072, "read chunk");
  integer(limit, 0, FRAME_BUDGET.bytes, "read cap");
  const handle = await open(source.path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(limit)) {
      throw new RangeError("input stream outside read cap");
    }
    const reader = new FrameStream(source.id);
    const chunk = Buffer.alloc(chunkSize);
    let offset = 0;
    const known = Number(before.size);
    while (offset < known) {
      const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, known - offset), offset);
      if (!bytesRead) {
        throw new RangeError("source shortened while scanning");
      }
      reader.feed(chunk.subarray(0, bytesRead));
      offset += bytesRead;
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
  let available = FRAME_BUDGET.bytes * 2;
  const received = [];
  for (const source of sources) {
    const data = await readSource(source, chunkSize, Math.min(available, FRAME_BUDGET.bytes));
    available -= data.data.bytes;
    received.push(data);
  }
  return openProgram(received);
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
