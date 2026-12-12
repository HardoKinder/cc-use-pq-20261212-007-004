import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { id, integer, locale, type Locale } from "./program/events.js";
import { readDocument, resumeFiles, scanFiles, streamFiles } from "./program/files.js";
import { sealProgress } from "./program/progress.js";
import { areaLedger, issueWindow, compareSources } from "./program/ledger.js";
import { walkSchedule, stopSummary } from "./signs/sweep.js";
import { scanDifferences } from "./stream/provenance.js";
import { location, readSource } from "./program/files.js";
import { explainDisplay, overlappingDisplays, routeHandoff } from "./signs/explain.js";
import { inventory } from "./program/intake.js";
import { assembleBoard, boardDiff } from "./signs/boards.js";
import { compareLanguages } from "./signs/localized.js";
import { publishBoard, verifyBoard } from "./signs/edition.js";
import { bundledDigest, selectedOrigins } from "./signs/distribution.js";
import { editorHistory, issueRegister, routeHistory, shutdownReport } from "./signs/reports.js";

const HELP = [
  "inventory CHUNK ID=PATH...",
  "checkpoint CHUNK PROGRESS ID=PATH...",
  "resume CHUNK PROGRESS ID=PATH...",
  "walk CHUNK AREA VERSION FROM TO LOCALE LIMIT SOURCE...",
  "stops CHUNK AREA VERSION FROM TO LOCALE SOURCE...",
  "ledger CHUNK AREA LIMIT SOURCE...",
  "source-issues CHUNK TAG OFFSET LIMIT SOURCE...",
  "stream-diff CHUNK LIMIT BEFORE AFTER",
  "area-diff CHUNK AREA LIMIT BEFORE... -- AFTER...",
  "board CHUNK AREA VERSION FROM TO LOCALES SOURCE...",
  "explain CHUNK AREA VERSION FROM TO DISPLAY LOCALE SOURCE...",
  "overlaps CHUNK AREA VERSION FROM TO LIMIT SOURCE...",
  "handoff CHUNK AREA OLD NEW SOURCE...",
  "save CHUNK AREA VERSION FROM TO LOCALES RECEIPT SOURCE...",
  "verify CHUNK RECEIPT SOURCE...",
  "origins CHUNK RECEIPT LIMIT SOURCE...",
  "bundle CHUNK AREA VERSION FROM TO LOCALE BYTES SOURCE...",
  "diff CHUNK AREA VERSION FROM TO LOCALES BEFORE... -- AFTER...",
  "routes CHUNK AREA SOURCE...",
  "editors CHUNK AREA DISPLAY LOCALE SOURCE...",
  "language CHUNK AREA LANG1 LANG2 LIMIT SOURCE...",
  "alerts CHUNK AREA VERSION FROM TO LIMIT SOURCE...",
  "closed CHUNK AREA STOP FROM TO SOURCE...",
].join("\n");

function numeric(raw: string, min: number, max: number) {
  if (!/^(0|[1-9][0-9]{0,8})$/.test(raw)) {
    throw new RangeError("invalid number");
  }
  return integer(Number(raw), min, max, "numeric parameter");
}

function get(args: string[], n: number) {
  if (!args[n]) {
    throw new RangeError("missing argument " + (n + 1));
  }
  return args[n];
}

function request(args: string[]) {
  return [id(args[0]), numeric(args[1], 1, 65535), numeric(args[2], 0, 43200), numeric(args[3], 0, 43200)] as const;
}

function languages(raw: string) {
  return raw.split(",").map(locale);
}

export async function command(args: string[]) {
  const [verb, n, ...fields] = args;
  if (!verb || verb === "--help") {
    return HELP;
  }
  const chunk = numeric(n, 1, 131072);
  const source = (paths: string[]) => streamFiles(paths, chunk);
  if (verb === "walk" || verb === "stops") {
    const lang = locale(fields[4]);
    const current = await source(fields.slice(verb === "walk" ? 6 : 5));
    return verb === "walk" ? walkSchedule(current, ...request(fields), lang, numeric(fields[5], 1, 200))
      : stopSummary(current, ...request(fields), lang);
  }
  if (verb === "ledger") {
    return areaLedger(await source(fields.slice(2)), id(fields[0]), "all", numeric(fields[1], 1, 200));
  }
  if (verb === "source-issues") {
    const program = await source(fields.slice(3));
    return issueWindow(program, id(fields[0]), numeric(fields[1], 0, 16 * 1024 * 1024), numeric(fields[2], 1, 200));
  }
  if (verb === "stream-diff") {
    const limit = numeric(fields[0], 1, 200);
    // Comparisons only need ranges and digests, so parsed values are dropped
    // as soon as each payload is validated.
    const earlier = await readSource(location(get(fields, 1)), chunk, 16 * 1024 * 1024, { retain: "proofs" });
    const next = await readSource(location(get(fields, 2)), chunk, 16 * 1024 * 1024, { retain: "proofs" });
    return scanDifferences(earlier.data, next.data, limit);
  }
  if (verb === "area-diff") {
    const divider = fields.indexOf("--", 2);
    if (divider <= 2 || divider + 1 >= fields.length || fields.indexOf("--", divider + 1) !== -1) {
      throw new RangeError("separate the two material lists with --");
    }
    const earlier = await source(fields.slice(2, divider));
    const next = await source(fields.slice(divider + 1));
    return compareSources(earlier, next, id(fields[0]), numeric(fields[1], 1, 200));
  }
  if (verb === "inventory") {
    return inventory(await source(fields));
  }
  if (verb === "checkpoint") {
    const scanned = await scanFiles(fields.slice(1), chunk);
    const document = sealProgress(scanned.progress);
    await writeFile(get(fields, 0), JSON.stringify(document) + "\n", { flag: "wx" });
    return { saved: true, sources: document.sources.length, materials: scanned.materials };
  }
  if (verb === "resume") {
    const progress = await readDocument(get(fields, 0), 8 * 1024 * 1024);
    const result = await resumeFiles(fields.slice(1), chunk, progress);
    return { sources: result.program.sources, accepted: result.program.accepted.size,
      controversial: Array.from(result.program.conflicting.keys()).sort(),
      duplicates: result.program.duplicates, suspended: result.suspended,
      progressState: result.progressState, ...(result.note ? { note: result.note } : {}),
      attestations: result.attestations, materials: result.materials,
      progress: sealProgress(result.progress) };
  }
  if (verb === "verify" || verb === "origins") {
    const proof = await readDocument(get(fields, 0), 8 * 1024 * 1024);
    return verb === "verify" ? verifyBoard(await source(fields.slice(1)), proof)
      : selectedOrigins(await source(fields.slice(2)), proof, numeric(fields[1], 1, 200));
  }
  if (verb === "routes") {
    return routeHistory(await source(fields.slice(1)), id(fields[0]));
  }
  if (verb === "editors") {
    return editorHistory(await source(fields.slice(3)), id(fields[0]), id(fields[1]), locale(fields[2]));
  }
  if (verb === "language") {
    return compareLanguages(await source(fields.slice(4)), id(fields[0]), locale(fields[1]), locale(fields[2]), numeric(fields[3], 1, 200));
  }
  if (verb === "closed") {
    return shutdownReport(await source(fields.slice(4)), id(fields[0]), id(fields[1]),
      numeric(fields[2], 0, 43200), numeric(fields[3], 0, 43200));
  }
  if (verb === "alerts") {
    return issueRegister(await source(fields.slice(5)), ...request(fields), numeric(fields[4], 1, 200));
  }
  if (verb === "diff") {
    const split = fields.indexOf("--", 5);
    if (split <= 5 || split === fields.length - 1 || fields.indexOf("--", split + 1) >= 0) {
      throw new RangeError("separate the two material lists with --");
    }
    const before = assembleBoard(await source(fields.slice(5, split)), ...request(fields), languages(get(fields, 4)));
    const after = assembleBoard(await source(fields.slice(split + 1)), ...request(fields), languages(get(fields, 4)));
    return boardDiff(before, after, 200);
  }
  if (verb === "explain") {
    return explainDisplay(await source(fields.slice(6)), ...request(fields), id(fields[4]), locale(fields[5]));
  }
  if (verb === "overlaps") {
    return overlappingDisplays(await source(fields.slice(5)), ...request(fields), numeric(fields[4], 1, 200));
  }
  if (verb === "handoff") {
    return routeHandoff(await source(fields.slice(3)), id(fields[0]), numeric(fields[1], 1, 65535), numeric(fields[2], 1, 65535));
  }
  if (verb === "board" || verb === "save" || verb === "bundle") {
    const list = languages(get(fields, 4));
    const data = await source(fields.slice(verb === "board" ? 5 : 6));
    const board = assembleBoard(data, ...request(fields), list);
    if (verb === "board") {
      return board;
    }
    if (verb === "bundle") {
      if (list.length !== 1) {
        throw new RangeError("bundle needs one language");
      }
      return bundledDigest(board, list[0], numeric(fields[5], 1, 8 * 1024 * 1024));
    }
    const release = publishBoard(board);
    if (!release) {
      return { saved: false, unavailable: board.unavailable, issues: board.issues };
    }
    await writeFile(get(fields, 5), JSON.stringify(release) + "\n", { flag: "wx" });
    return { saved: true, edition: release };
  }
  throw new RangeError(HELP);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const output = await command(process.argv.slice(2));
    process.stdout.write((typeof output === "string" ? output : JSON.stringify(output, null, 2)) + "\n");
  } catch (error) {
    process.exitCode = 1;
    process.stderr.write((error instanceof Error ? error.message : String(error)) + "\n");
  }
}
