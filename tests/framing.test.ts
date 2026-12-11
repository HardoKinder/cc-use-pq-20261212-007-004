import test from "node:test";
import assert from "node:assert/strict";
import { consume, encodeFrame, FRAME_BUDGET, FrameStream, hash } from "../src/stream/framing.js";
import { replayRanges, rangeSummary, scanDifferences, verifyPayload } from "../src/stream/provenance.js";
import { layout, parts, project } from "../examples/fixtures.js";

const name = "route-a";

test("all byte boundaries preserve UTF-8, JSON escaping, coordinates, and digests", () => {
  const dataset = [{ title: "岭上展览 🎐" }, null, ["café", "\\", "line\nbreak"], 6, true];
  const data = layout(dataset);
  const reference = consume(name, [data]);
  assert.deepEqual(reference.frames.map(row => row.value), dataset);
  assert.deepEqual(reference.issues, []);
  for (let pivot = 0; pivot <= data.length; pivot++) {
    assert.deepEqual(consume(name, [data.subarray(0, pivot), new Uint8Array(), data.subarray(pivot)]), reference);
  }
  for (const chunk of [1, 2, 7, 13, 64]) {
    assert.deepEqual(consume(name, parts(data, chunk)), reference);
  }
  assert.equal(reference.frames[0].from, 0);
  assert.equal(reference.frames.at(-1)?.to, data.length);
  assert.equal(reference.bytes, data.length);
  const first = reference.frames[0];
  const start = data.indexOf(124, first.from) + 1;
  assert.equal(first.payloadHash, hash(data.subarray(start, first.to - 1)));
});

test("framing has deterministic classifications in the presence of damaged material", () => {
  const prefix = Buffer.from([30]);
  const broken = [
    Buffer.from("unexpected bytes"),
    Buffer.concat([prefix, Buffer.from("0|", "ascii")]),
    Buffer.concat([prefix, Buffer.from("9999999|", "ascii")]),
    Buffer.concat([prefix, Buffer.from([49, 124, 255, 10])]),
    Buffer.concat([prefix, Buffer.from("1|!", "ascii")]),
    encodeFrame({ confirmed: "last" }),
    Buffer.concat([prefix, Buffer.from("4|{", "ascii")]),
  ];
  const all = Buffer.concat(broken);
  const consolidated = consume(name, [all]);
  assert.deepEqual(consolidated.issues.map(row => row.kind), ["unframed", "header", "size", "body", "terminator", "truncated"]);
  assert.deepEqual(consolidated.issues.map(row => row.reference), [undefined, 1, 2, 3, 4, 6]);
  assert.equal(consolidated.totalIssues, 6);
  assert.deepEqual(consolidated.frames.map(row => row.value), [{ confirmed: "last" }]);
  assert.deepEqual(consume(name, parts(all, 1)), consolidated);
  assert.deepEqual(replayRanges(all, name, [7, 1, 23, 2]), consolidated);
});

test("a new start marker inside a partial payload remains a usable new frame", () => {
  const prefix = Buffer.from([30, 55, 124, 34, 120]);
  const next = encodeFrame({ name: "event" });
  const binary = Buffer.concat([prefix, next]);
  const result = replayRanges(binary, name, [2, 1, 13]);
  assert.equal(result.totalIssues, 1);
  assert.deepEqual(result.issues, [{ source: name, offset: 0, kind: "truncated", reference: 1 }]);
  assert.deepEqual(result.frames.map(row => [row.ordinal, row.from, row.to]), [[2, prefix.length, binary.length]]);
  assert.equal((result.frames[0].value as { name: string }).name, "event");
});

test("end of input makes prefix, payload and missing terminator distinct from success", () => {
  const full = encodeFrame({ n: 5 });
  for (const end of [1, 2, 4, full.length - 1]) {
    const bytes = full.subarray(0, end);
    const output = consume(name, parts(bytes, 1));
    assert.deepEqual(output.frames, []);
    assert.equal(output.issues[0].kind, "truncated");
    assert.equal(output.issues[0].offset, 0);
  }
  assert.deepEqual(consume(name, []).issues, []);
  const done = new FrameStream(name);
  done.finish();
  assert.throws(() => done.feed(Buffer.alloc(1)), /already closed/);
  assert.throws(() => done.finish(), /already closed/);
});

test("input caps preserve bounded diagnostic storage and stable frame count", () => {
  const invalid = Buffer.from([30, 65]);
  const overflow = Buffer.concat(Array.from({ length: FRAME_BUDGET.records + 2 }, () => invalid));
  const normal = consume(name, [overflow]);
  assert.equal(normal.totalIssues, FRAME_BUDGET.records + 1);
  assert.equal(normal.issues.length, FRAME_BUDGET.issues);
  assert.deepEqual(normal.frames, []);
  assert.equal(normal.bytes, overflow.length);
  assert.deepEqual(replayRanges(overflow, name, [14, 1, 3]), normal);
  assert.throws(() => encodeFrame("a".repeat(FRAME_BUDGET.payload)), /outside budget/);
  assert.throws(() => encodeFrame(undefined), /JSON payload/);
  assert.throws(() => new FrameStream("tag invalid"), /source identifier/);
});

test("offset checks distinguish mutation from shifted identical payload", () => {
  const f = project();
  const base = consume(name, [f.routeSource]);
  const extra = Buffer.concat([Buffer.from("gap"), f.routeSource]);
  const after = consume(name, parts(extra, 1));
  const delta = scanDifferences(base, after, 1);
  assert.deepEqual(delta.totals, { same: 0, moved: 2, different: 0, missing: 0, new: 0 });
  assert.equal(delta.omitted, 1);
  assert.equal(delta.issuesAfter, 1);
  const proof = base.frames[0];
  assert.equal(verifyPayload(proof, parts(f.routeSource, 1)).valid, true);
  assert.equal(verifyPayload(proof, [extra]).valid, false);
  const range = rangeSummary([base], 1, proof.to + 1, 1);
  assert.equal(range.frames, 2);
  assert.equal(range.rows[0].complete, false);
  assert.equal(range.rows[0].shared, proof.to - 1);
  assert.equal(range.omitted, 1);
});

test("escaped separators and line breaks are data after declared decoding", () => {
  const words = ["separator: \u001e", "pipe | not delimiter", "line\nnext"];
  const encoded = layout(words);
  const actual = consume(name, parts(encoded, 1));
  assert.equal(actual.frames.length, words.length);
  assert.deepEqual(actual.frames.map(frame => frame.value), words);
  assert.deepEqual(actual.issues, []);
  const bad = Buffer.from([30, 50, 124, 195, 0, 10]);
  assert.equal(consume(name, [bad]).issues[0].kind, "body");
});

test("chunk and query schedules have explicit accepted ranges", () => {
  const material = encodeFrame("hello");
  assert.throws(() => replayRanges(material, name, []), /chunk schedule/);
  assert.throws(() => replayRanges(material, name, [0, 1]), /chunk size/);
  assert.throws(() => replayRanges(material, name, [131_073]), /chunk size/);
  const before = consume(name, [material]);
  assert.throws(() => scanDifferences(before, before, 201), /audit limit/);
  assert.throws(() => rangeSummary([before], 20, 19, 2), /range ends/);
});

test("the permitted payload bound and actual byte count agree byte-for-byte", () => {
  const value = "x".repeat(FRAME_BUDGET.payload - 2);
  const input = encodeFrame(value);
  const chunked = replayRanges(input, name, [1, 1024, 8191]);
  assert.equal(chunked.frames[0].value, value);
  assert.equal(chunked.frames.length, 1);
  assert.equal(chunked.bytes, input.length);
  assert.deepEqual(chunked.issues, []);
  assert.deepEqual(consume(name, [input]), chunked);
});

test("multiple independent source streams may each use the same ordinal", () => {
  const p = project();
  const route = consume("route", parts(p.routeSource, 2));
  const captions = consume("editors", parts(p.captionSource, 3));
  assert.equal(route.frames[0].ordinal, captions.frames[0].ordinal);
  assert.notEqual(route.frames[0].source, captions.frames[0].source);
  const report = rangeSummary([route, captions], 0, 5, 2);
  assert.equal(report.frames, 2);
  assert.equal(report.bytes, 10);
  assert.deepEqual(report.rows.map(item => [item.proof.source, item.complete]), [["route", false], ["editors", false]]);
  assert.equal(report.omitted, 0);
});

test("physical report preserves distinct additions, losses and semantic changes", () => {
  const a = layout([{ stage: "yes" }, { abandoned: "yes" }, { retained: "yes" }]);
  const b = Buffer.concat([encodeFrame({ stage: "no" }), Buffer.from([30, 100]), encodeFrame({ retained: "yes" }),
    encodeFrame({ late: "yes" })]);
  const prior = consume(name, [a]);
  const present = replayRanges(b, name, [11, 1, 3]);
  const result = scanDifferences(prior, present, 200);
  assert.deepEqual(result.totals, { same: 0, moved: 1, different: 1, missing: 1, new: 1 });
  assert.deepEqual(result.changes.map(row => [row.ordinal, row.label]), [[1, "different"], [2, "missing"], [3, "moved"], [4, "new"]]);
  assert.equal(result.issuesBefore, 0);
  assert.equal(result.issuesAfter, 1);
  assert.equal(result.omitted, 0);
});

test("the source byte ceiling stops reading before a later legitimate record", () => {
  const junk = Buffer.alloc(FRAME_BUDGET.bytes, 32);
  const source = Buffer.concat([junk, encodeFrame({ unexpected: "future" })]);
  const result = consume(name, parts(source, 65536));
  assert.equal(result.bytes, FRAME_BUDGET.bytes);
  assert.deepEqual(result.frames, []);
  assert.equal(result.totalIssues, 2);
  assert.deepEqual(result.issues.map(row => row.kind), ["unframed", "budget"]);
  assert.equal(result.issues[1].offset, FRAME_BUDGET.bytes);
});
