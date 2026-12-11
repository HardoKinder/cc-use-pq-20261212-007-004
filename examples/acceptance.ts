import assert from "node:assert/strict";
import { assembleBoard } from "../src/signs/boards.js";
import { publishBoard, verifyBoard } from "../src/signs/edition.js";
import { program, area, project, window } from "./fixtures.js";

const material = project();
const base = material.programs();
const tiny = material.programs(1);
const view = assembleBoard(base, area, 1, ...window, ["zh", "en"]);
const granular = assembleBoard(tiny, area, 1, ...window, ["zh", "en"]);
assert.deepEqual(granular, view);
assert.deepEqual(view.notices.map(row => row.text), ["Hill walk café", "山风与陶笛 🎐"]);
const release = publishBoard(view);
assert.ok(release);
assert.deepEqual(verifyBoard(tiny, release), { verified: true });
const outOfDate = program([material.route, material.event], [material.first, material.second,
  material.c1, { ...material.c2, reviewer: material.second.author }], 1);
const held = assembleBoard(outOfDate, area, 1, ...window, ["zh", "en"]);
assert.deepEqual(held.unavailable.map(row => [row.language, row.cause]), [["en", "caption same-editor"]]);
assert.equal(publishBoard(held), null);
console.log(JSON.stringify({ chunkEquivalent: true, notices: view.notices.length, held: held.unavailable[0].cause }));
