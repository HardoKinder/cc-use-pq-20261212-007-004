import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { program, project, area, window } from "../examples/fixtures.js";
import { assembleBoard, boardDiff } from "../src/signs/boards.js";
import { publishBoard, readEdition, verifyBoard } from "../src/signs/edition.js";
import { selectedOrigins, publishBundle, bundledDigest } from "../src/signs/distribution.js";
import { location, readDocument, streamFiles } from "../src/program/files.js";
import { command } from "../src/main.js";

function observe() {
  const fixture = project();
  const data = fixture.programs();
  const board = assembleBoard(data, area, 1, ...window, ["zh", "en"]);
  const edition = publishBoard(board)!;
  return { fixture, data, board, edition };
}

test("publication captures all public strings and independently traceable origins", () => {
  const { fixture, board, edition } = observe();
  assert.equal(edition.type, "route-board/1");
  assert.deepEqual(edition.notices, board.notices);
  assert.equal(edition.notices.length, 2);
  assert.equal(edition.notices[0].text, fixture.second.text);
  assert.deepEqual(readEdition(JSON.parse(JSON.stringify(edition))), edition);
  for (const split of [1, 2, 7, 19, 257]) {
    const result = verifyBoard(fixture.programs(split), edition);
    assert.deepEqual(result, { verified: true });
  }
  assert.equal(publishBoard({ ...board, notices: [] }), null);
  assert.equal(publishBoard({ ...board, issues: ["awaiting confirmation"] }), null);
});

test("saved bytes are checked against the structured and ordered payload", () => {
  const { data, edition } = observe();
  const altered = structuredClone(edition);
  altered.notices[0].text = "text changed";
  assert.deepEqual(verifyBoard(data, altered), { verified: false, reason: "edition fingerprint does not verify" });
  const duplicates = structuredClone(edition);
  duplicates.notices.push(duplicates.notices[0]);
  assert.throws(() => readEdition(duplicates), /duplicate notice/);
  const unjustified = structuredClone(edition);
  unjustified.notices[0].fallback = true;
  assert.throws(() => readEdition(unjustified), /fallback declaration/);
  const ranged = structuredClone(edition);
  ranged.notices[0].witnesses[0].to = ranged.notices[0].witnesses[0].from;
  assert.throws(() => readEdition(ranged), /last byte/);
  const sparse = { ...edition, locales: ["zh", "en"] };
  assert.throws(() => readEdition(sparse), /unordered language/);
});

test("unchanged presentation can still require changed provenance to be reviewed", () => {
  const { fixture, edition } = observe();
  const shift = program([fixture.route, fixture.event], [fixture.second, fixture.first, fixture.c1, fixture.c2], 1);
  const current = verifyBoard(shift, edition);
  assert.deepEqual(current, { verified: false, reason: "current witness set differs" });
  const evidence = selectedOrigins(shift, edition, 1);
  assert.equal(evidence.results.length, 1);
  assert.equal(evidence.omitted, evidence.total - 1);
  assert.ok(evidence.summary.changed >= 2);
  const missing = program([fixture.route, fixture.event], [fixture.first, fixture.c1]);
  const reduced = selectedOrigins(missing, edition, 200);
  assert.ok(reduced.summary.missing > 0);
  assert.equal(reduced.total, reduced.results.length);
});

test("files are read incrementally with strict independent material IDs", async t => {
  const { fixture, board } = observe();
  const root = await mkdtemp(join(tmpdir(), "route-program-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const events = join(root, "programme");
  const drafts = join(root, "captions");
  await writeFile(events, fixture.routeSource);
  await writeFile(drafts, fixture.captionSource);
  const argumentsFor = ["route=" + events, "editors=" + drafts];
  assert.deepEqual(location(argumentsFor[0]), { path: events, id: "route" });
  for (const size of [1, 4_096, 131_072]) {
    const received = await streamFiles(argumentsFor, size);
    assert.deepEqual(assembleBoard(received, area, 1, ...window, ["en", "zh"]), board);
  }
  await assert.rejects(streamFiles([argumentsFor[0], argumentsFor[0]], 7), /unique/);
  await assert.rejects(streamFiles(["route=" + root], 4), /outside read cap/);
  await assert.rejects(streamFiles([], 4), /provide one/);
  assert.throws(() => location("bad"), /id=path/);
  await assert.rejects(readDocument(events, 2), /outside read cap/);
});

test("outgoing bytes respect UTF-8 budget and claim the actual normalized content", () => {
  const { board } = observe();
  const zh = publishBundle(board, 20000, "zh");
  assert.equal(zh.displayable.length, 1);
  const trueBytes = Buffer.byteLength(JSON.stringify(zh.displayable[0]) + "\n");
  assert.equal(zh.bytes, trueBytes);
  assert.ok(zh.bytes > JSON.stringify(zh.displayable[0]).length + 1);
  const fit = publishBundle(board, trueBytes, "zh");
  assert.equal(fit.displayable.length, 1);
  const notFit = publishBundle(board, trueBytes - 1, "zh");
  assert.equal(notFit.bytes, 0);
  assert.deepEqual(notFit.omitted, ["show"]);
  assert.match(bundledDigest(board, "en", 20000).byteDigest, /^[a-f0-9]{64}$/);
  assert.throws(() => publishBundle(board, 0, "zh"), /display budget/);
});

test("CLI produces the same edition for materially different byte scheduling", async t => {
  const { fixture, edition } = observe();
  const root = await mkdtemp(join(tmpdir(), "route-receipts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "route");
  const editors = join(root, "editors");
  const receipt = join(root, "release.json");
  await writeFile(source, fixture.routeSource);
  await writeFile(editors, fixture.captionSource);
  const paths = ["route=" + source, "editors=" + editors];
  const result = await command(["save", "1", area, "1", "10", "120", "en,zh", receipt, ...paths]);
  assert.deepEqual(result, { saved: true, edition });
  assert.deepEqual(JSON.parse(await readFile(receipt, "utf-8")), edition);
  assert.deepEqual(await command(["verify", "8192", receipt, ...paths]), { verified: true });
  await assert.rejects(command(["save", "2", area, "1", "10", "120", "en,zh", receipt, ...paths]), /EEXIST/);
  const check = await command(["board", "1", area, "1", "10", "120", "en,zh", ...paths]);
  assert.ok(check && typeof check === "object" && "notices" in check);
  await assert.rejects(command(["board", "0", area, "1", "10", "120", "en", ...paths]), /invalid numeric/);
  await assert.rejects(command(["diff", "10", area, "1", "10", "120", "en", ...paths, "--"]), /separate/);
});

test("difference reports verify the whole public scope before counting changes", () => {
  const { board } = observe();
  assert.throws(() => boardDiff(board, { ...board, to: board.to - 1 }, 5), /different scopes/);
  const empty = { ...board, notices: [] };
  const view = boardDiff(empty, board, 1);
  assert.deepEqual(view.changes, { added: 2, removed: 0, revised: 0 });
  assert.equal(view.count, 2);
  assert.equal(view.remaining, 1);
  const update = structuredClone(board);
  update.notices[0].text = "Alt";
  const revised = boardDiff(board, update, 1);
  assert.equal(revised.changes.revised, 1);
  assert.equal(revised.entries[0].after?.text, "Alt");
  assert.deepEqual(boardDiff(board, board, 1).entries, []);
});

test("documents with no authorized audience are not rendered even if the source is complete", () => {
  const { data } = observe();
  assert.throws(() => assembleBoard(data, area, 1, ...window, []), /language selection/);
  const view = assembleBoard(data, area, 2, ...window, ["en"]);
  assert.equal(view.notices.length, 0);
  assert.deepEqual(view.issues, ["route version absent"]);
  assert.equal(publishBoard(view), null);
});
