import { integer, id, type Proof } from "../program/events.js";
import { consume, FRAME_BUDGET, type FrameRead } from "./framing.js";

function seek(event: Proof, packet: FrameRead) {
  return packet.frames.find(frame => frame.source === event.source && frame.ordinal === event.ordinal);
}

export function verifyPayload(proof: Proof, source: Iterable<Uint8Array>) {
  id(proof.source);
  integer(proof.ordinal, 1, FRAME_BUDGET.records, "proof ordinal");
  const packet = consume(proof.source, source);
  const found = seek(proof, packet);
  if (!found) {
    return { valid: false as const, cause: "frame is not present",
      reasons: packet.issues.filter(row => row.reference === proof.ordinal) };
  }
  if (found.from !== proof.from || found.to !== proof.to || found.payloadHash !== proof.payloadHash) {
    return { valid: false as const, cause: "frame range or payload changed", found };
  }
  return { valid: true as const, found };
}

export function scanDifferences(left: FrameRead, right: FrameRead, limit: number) {
  integer(limit, 1, 200, "audit limit");
  const a = new Map(left.frames.map(frame => [frame.ordinal, frame]));
  const b = new Map(right.frames.map(frame => [frame.ordinal, frame]));
  const ordinals = Array.from(new Set([...a.keys(), ...b.keys()])).sort((x, y) => x - y);
  const totals = { same: 0, moved: 0, different: 0, missing: 0, new: 0 };
  const changes = [];
  for (const ordinal of ordinals) {
    const previous = a.get(ordinal);
    const next = b.get(ordinal);
    if (previous?.payloadHash === next?.payloadHash && previous?.from === next?.from && previous?.to === next?.to) {
      totals.same++;
      continue;
    }
    const label = !previous ? "new" : !next ? "missing" : previous.payloadHash === next.payloadHash ? "moved" : "different";
    totals[label]++;
    if (changes.length < limit) {
      changes.push({ ordinal, label, previous: previous ?? null, next: next ?? null });
    }
  }
  const changed = ordinals.length - totals.same;
  return { totals, omitted: changed - changes.length, changes,
    issuesBefore: left.totalIssues, issuesAfter: right.totalIssues };
}

export function replayRanges(input: Uint8Array, label: string, sizes: number[]) {
  id(label);
  if (!sizes.length || sizes.length > 32) {
    throw new RangeError("invalid chunk schedule");
  }
  const checked = sizes.map(size => integer(size, 1, 131072, "chunk size"));
  function* chunks() {
    let start = 0;
    let i = 0;
    while (start < input.length) {
      const end = Math.min(input.length, start + checked[i]);
      yield input.subarray(start, end);
      i = (i + 1) % checked.length;
      start = end;
    }
  }
  return consume(label, chunks());
}

export function rangeSummary(packets: FrameRead[], low: number, high: number, limit: number) {
  integer(low, 0, FRAME_BUDGET.bytes, "range starts");
  integer(high, low, FRAME_BUDGET.bytes, "range ends");
  integer(limit, 1, 200, "report cap");
  const rows = [];
  let frames = 0;
  let bytes = 0;
  for (const packet of packets) {
    for (const frame of packet.frames) {
      if (frame.from >= high || frame.to <= low) {
        continue;
      }
      const shared = Math.min(high, frame.to) - Math.max(low, frame.from);
      frames++;
      bytes += shared;
      if (rows.length < limit) {
        const { value: _, ...proof } = frame;
        rows.push({ proof, complete: frame.from >= low && frame.to <= high, shared });
      }
    }
  }
  return { from: low, to: high, frames, bytes, omitted: frames - rows.length, rows };
}
