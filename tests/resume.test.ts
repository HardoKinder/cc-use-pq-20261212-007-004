import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { consume, encodeFrame, hash } from "../src/stream/framing.js";
import { inspectProgress, progressFrom, readProgress, sealProgress, type SourceProgress } from "../src/program/progress.js";
import { resumeFiles, scanFiles } from "../src/program/files.js";
import { command } from "../src/main.js";
import { openProgram } from "../src/program/intake.js";
import { assembleBoard } from "../src/signs/boards.js";
import { publishBoard } from "../src/signs/edition.js";
import { area, layout, parts, project, window } from "../examples/fixtures.js";

const p = project();

function sealed(rows: SourceProgress[]) {
  return JSON.parse(JSON.stringify(sealProgress(rows)));
}

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "intake-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const route = join(root, "route");
  const editors = join(root, "editors");
  const receipt = join(root, "progress.json");
  await writeFile(route, p.routeSource);
  await writeFile(editors, p.captionSource);
  return { root, route, editors, receipt };
}

function editionOf(program: ReturnType<typeof openProgram>) {
  return publishBoard(assembleBoard(program, area, 1, ...window, ["zh", "en"]))!;
}

test("a saved position covers only complete records, even at half a character", () => {
  const data = p.captionSource;
  for (let end = 1; end <= data.length; end++) {
    const partial = consume("editors", parts(data.subarray(0, end), 1));
    const cursor = partial.cursor!;
    assert.ok(cursor.committed <= end);
    assert.ok(cursor.pendingBytes === end - cursor.committed);
    const whole = consume("editors", [data]);
    const before = whole.cursor!.witnesses.filter(row => row.to <= cursor.committed);
    assert.deepEqual(cursor.witnesses, before);
    // Everything before the saved position is one contiguous accepted prefix.
    assert.equal(cursor.segment.from, 0);
    assert.equal(cursor.segment.to, cursor.committed);
    assert.equal(cursor.segment.digest, hash(data.subarray(0, cursor.committed)));
  }
});

test("a repeated segment is counted once and keeps the original witnesses", () => {
  const once = consume("editors", parts(p.captionSource, 3));
  const twice = consume("editors", parts(Buffer.concat([p.captionSource, p.captionSource]), 5));
  assert.equal(twice.frames.length, once.frames.length * 2);
  const before = openProgram([{ id: "editors", data: once }]);
  const after = openProgram([{ id: "editors", data: twice }]);
  assert.equal(after.duplicates, once.frames.length);
  assert.deepEqual(Array.from(after.accepted.keys()), Array.from(before.accepted.keys()));
  for (const [key, item] of before.accepted) {
    assert.deepEqual(after.accepted.get(key)!.origins, item.origins);
  }
});

test("recovery from a saved position reproduces the same edition and old evidence", async t => {
  const { route, editors, receipt } = await workspace(t);
  await writeFile(editors, Buffer.concat([p.captionSource, p.captionSource]));
  const saved = await scanFiles([`route=${route}`, `editors=${editors}`], 9);
  await writeFile(receipt, JSON.stringify(sealProgress(saved.progress)) + "\n");
  const report = await resumeFiles([`route=${route}`, `editors=${editors}`], 11, JSON.parse(await readFile(receipt, "utf-8")));
  assert.deepEqual(report.suspended, []);
  assert.ok(report.program.duplicates > 0);
  assert.deepEqual(report.materials.map(row => row.checkpoint), ["confirmed", "confirmed"]);
  for (const row of report.attestations) {
    assert.equal(row.changed, 0);
    assert.equal(row.missing, 0);
    assert.equal(row.from, null);
    assert.equal(row.to, null);
  }
  assert.deepEqual(editionOf(report.program), editionOf(p.programs()));
});

test("a stale or missing resume point suspends only its own range", async t => {
  const { route, editors } = await workspace(t);
  const whole = consume("editors", [p.captionSource]).cursor!;
  const position = progressFrom(whole);
  const beyond = { ...position, bytes: position.bytes + 32, resume: position.resume + 32 };
  const moved = { ...position, prefix: "b".repeat(64) };
  const unrelated = { ...position, source: "archive", bytes: 10, resume: 10, ordinal: 0, records: 0, witnesses: [], issues: [], totalIssues: 0 };
  const report = await resumeFiles([`route=${route}`, `editors=${editors}`], 5, sealed([beyond, moved, unrelated]));
  assert.deepEqual(report.suspended.map(row => [row.source, row.reason]).sort(), [
    ["archive", "saved source is not supplied"],
    ["editors", "saved position is beyond the material"],
  ]);
  // The route material and the readable tail of the captions still contribute.
  assert.ok(report.program.accepted.size > 0);
  assert.ok(report.program.sources.some(row => row.id === "editors"));
  const board = assembleBoard(report.program, area, 1, ...window, ["zh", "en"]);
  assert.equal(board.notices.length, 2);
});

test("two materials sharing one name are suspended instead of merged", async t => {
  const root = await mkdtemp(join(tmpdir(), "intake-shared-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const one = join(root, "one");
  const two = join(root, "two");
  await writeFile(one, p.captionSource);
  await writeFile(two, layout([p.first]));
  const report = await resumeFiles([`editors=${one}`, `editors=${two}`, `route=${one}`], 4, sealed([]));
  assert.deepEqual(report.suspended, [{ source: "editors", from: 0, to: null, reason: "shared source name" }]);
  // The uniquely named route material is still processed on its own.
  assert.ok(report.program.sources.some(row => row.id === "route"));
  assert.equal(report.program.sources.some(row => row.id === "editors"), true);
  assert.deepEqual(report.progress.map(row => row.source), ["route"]);
  const stale = await resumeFiles([`editors=${one}`], 4, sealed([{
    source: "editors", bytes: 1, resume: 1, ordinal: 0, prefix: "c".repeat(64), records: 0, witnesses: [], issues: [], totalIssues: 0,
  }]));
  assert.deepEqual(stale.suspended.map(row => [row.source, row.reason]), [["editors", "saved prefix does not match the material"]]);
});

test("a progress document is verified before any of it is used", () => {
  const saved = sealProgress([progressFrom(consume("editors", [p.captionSource]).cursor!)]);
  assert.equal(readProgress(JSON.parse(JSON.stringify(saved))).sources.length, 1);
  const altered = structuredClone(saved);
  altered.sources[0].resume = 1;
  assert.equal(inspectProgress(altered).state, "invalid");
  const swapped = structuredClone(saved);
  swapped.sources[0].witnesses[0].from = 4;
  assert.equal(inspectProgress(swapped).state, "invalid");
  const extra = { ...structuredClone(saved), note: true };
  assert.equal(inspectProgress(extra).state, "invalid");
  const unknown = structuredClone(saved);
  (unknown.sources[0] as unknown as Record<string, unknown>).unknown = 1;
  assert.equal(inspectProgress(unknown).state, "invalid");
  const wrongLength = structuredClone(saved);
  wrongLength.sources[0].witnesses.push({ ...wrongLength.sources[0].witnesses[0], ordinal: 99 });
  assert.equal(inspectProgress(wrongLength).state, "invalid");
  const cursor = consume("editors", [p.captionSource]).cursor!;
  assert.throws(() => readProgress({ ...saved, digest: "0".repeat(64) }), /does not verify/);
  assert.throws(() => readProgress({ ...saved, sources: [{ ...saved.sources[0], witnesses: [] }] }), /do not match/);
  assert.equal(cursor.segment.from, 0);
});

test("half a record at save time is read again in full and changes nothing", async t => {
  const { route, editors } = await workspace(t);
  const cut = p.captionSource.length - 7;
  const partial = consume("editors", [p.captionSource.subarray(0, cut)]).cursor!;
  const report = await resumeFiles([`route=${route}`, `editors=${editors}`], 2, sealed([progressFrom(partial)]));
  assert.deepEqual(report.suspended, []);
  assert.equal(report.attestations[0].confirmed, partial.witnesses.length);
  assert.deepEqual(editionOf(report.program), editionOf(p.programs()));
  const stored = report.progress.find(row => row.source === "editors")!;
  assert.equal(stored.resume, p.captionSource.length);
  assert.equal(stored.prefix, hash(p.captionSource));
});

test("new material appended after a saved position is simply continued", async t => {
  const { route, editors } = await workspace(t);
  const extra = layout([{ ...p.first, text: "山风与陶笛", author: "writer-c" }]);
  await writeFile(editors, Buffer.concat([p.captionSource, extra]));
  const report = await resumeFiles([`route=${route}`, `editors=${editors}`], 3,
    sealed([progressFrom(consume("editors", [p.captionSource]).cursor!)]));
  assert.equal(report.attestations.find(row => row.source === "editors")!.confirmed, 4);
  assert.equal(report.progress.find(row => row.source === "editors")!.resume, p.captionSource.length + extra.length);
  assert.equal(report.program.duplicates, 0);
});

test("resumed and uninterrupted reads agree on positions and digests", async t => {
  const { route, editors } = await workspace(t);
  const bytes = Buffer.concat([p.captionSource, encodeFrame({ kind: "noise", value: "after the tail" })]);
  await writeFile(editors, bytes);
  const direct = consume("editors", parts(bytes, 6));
  const saved = await scanFiles([`route=${route}`, `editors=${editors}`], 6);
  const report = await resumeFiles([`route=${route}`, `editors=${editors}`], 6, sealed(saved.progress));
  const fresh = report.program.sources.find(row => row.id === "editors")!;
  assert.equal(fresh.bytes, direct.bytes);
  const after = report.progress.find(row => row.source === "editors")!;
  assert.deepEqual(after.witnesses, direct.cursor!.witnesses);
  assert.equal(after.prefix, hash(bytes.subarray(0, direct.cursor!.committed)));
});

test("a material that no longer fits the shared input ceiling is suspended alone", async t => {
  const root = await mkdtemp(join(tmpdir(), "intake-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const big = join(root, "big");
  const route = join(root, "route");
  const rows: Buffer[] = [];
  let size = 0;
  while (size < 16 * 1024 * 1024) {
    const frame = encodeFrame({ kind: "caption", area, display: "show", revision: 1, locale: "zh",
      text: "x".repeat(3000), author: "writer" });
    rows.push(frame);
    size += frame.length;
  }
  await writeFile(big, Buffer.concat(rows).subarray(0, 16 * 1024 * 1024));
  const report = await resumeFiles([`big=${big}`], 65_536, sealed([]));
  assert.equal(report.suspended.length, 0);
  assert.equal(report.program.sources[0].bytes, 16 * 1024 * 1024);
  await writeFile(route, p.routeSource);
  const held = await resumeFiles([`big=${big}`, `route=${route}`], 65_536, sealed([]));
  assert.deepEqual(held.suspended, [{ source: "route", from: 0, to: p.routeSource.length,
    reason: "material exceeds the remaining input budget" }]);
  assert.equal(held.program.sources.find(row => row.id === "route")!.bytes, 0);
});

test("a progress document that fails its own digest is discarded, not trusted", async t => {
  const { route, editors } = await workspace(t);
  const saved = sealProgress([progressFrom(consume("editors", [p.captionSource]).cursor!)]);
  const tampered = { ...JSON.parse(JSON.stringify(saved)), digest: "0".repeat(64) };
  const report = await resumeFiles([`route=${route}`, `editors=${editors}`], 6, tampered);
  assert.equal(report.progressState, "invalid");
  assert.deepEqual(report.suspended, []);
  assert.deepEqual(editionOf(report.program), editionOf(p.programs()));
});

test("a malformed payload is diagnosed once and never re-read as a record", async t => {
  const { route, editors } = await workspace(t);
  const broken = Buffer.concat([encodeFrame({ kind: "caption", area, display: "show", revision: 1,
    locale: "zh", text: "line\nbreak", author: "writer" }), p.captionSource.subarray(0, 120)]);
  await writeFile(editors, broken);
  const report = await resumeFiles([`route=${route}`, `editors=${editors}`], 7, sealed([]));
  assert.equal(report.suspended.length, 0);
  assert.ok(report.program.totalNotes >= 1);
  assert.ok(report.program.notes.some(note => note.kind === "invalid display text"));
});

test("CLI checkpoint and resume round-trip through files", async t => {
  const { route, editors, receipt } = await workspace(t);
  const saved = await command(["checkpoint", "5", receipt, `route=${route}`, `editors=${editors}`]);
  assert.deepEqual(saved && typeof saved === "object" && "saved" in saved ? saved.saved : null, true);
  const reused = await command(["resume", "5", receipt, `route=${route}`, `editors=${editors}`]);
  assert.ok(reused && typeof reused === "object" && "accepted" in reused);
  assert.deepEqual((reused as { suspended: unknown }).suspended, []);
  await assert.rejects(command(["checkpoint", "5", receipt, `route=${route}`]), /EEXIST/);
});
