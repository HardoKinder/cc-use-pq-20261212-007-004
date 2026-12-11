import { integer, locale, values, type Locale, type Proof } from "../program/events.js";
import { origins, type Program } from "../program/intake.js";
import { type Board } from "./boards.js";
import { readEdition } from "./edition.js";
import { hash } from "../stream/framing.js";

export function selectedOrigins(data: Program, input: unknown, limit: number) {
  const selected = readEdition(input);
  integer(limit, 1, 200, "proof row limit");
  const references = origins(selected.notices.flatMap(row => row.witnesses));
  const found = new Map<string, Proof>();
  for (const record of [...data.accepted.values(), ...Array.from(data.conflicting.values()).flat()]) {
    for (const proof of record.origins) {
      found.set(proof.source + "/" + proof.ordinal, proof);
    }
  }
  const summary = { missing: 0, changed: 0, confirmed: 0 };
  const results = [];
  for (const prior of references) {
    const current = found.get(prior.source + "/" + prior.ordinal);
    const state = !current ? "missing" : prior.payloadHash !== current.payloadHash
      || prior.from !== current.from || prior.to !== current.to ? "changed" : "confirmed";
    summary[state]++;
    if (results.length < limit) {
      results.push({ prior, current: current ?? null, state });
    }
  }
  return { total: references.length, omitted: references.length - results.length, summary, results };
}

export function publishBundle(board: Board, budget: number, lang: Locale) {
  integer(budget, 1, 8 * 1024 * 1024, "display budget");
  const candidates = board.notices.filter(row => row.requested === lang);
  const failures = board.unavailable.filter(row => row.language === lang || row.language === null);
  const rows = [];
  const omitted = [];
  let used = 0;
  for (const row of candidates) {
    const projection = { display: row.display, stop: row.stop, from: row.start, to: row.end,
      text: row.text, language: row.language, fallback: row.fallback };
    const size = Buffer.byteLength(JSON.stringify(projection) + "\n");
    if (size + used > budget) {
      omitted.push(row.display);
    } else {
      rows.push(projection);
      used += size;
    }
  }
  return { area: board.area, version: board.revision, language: lang, bytes: used, displayable: rows,
    omitted, unavailable: failures.map(row => row.display), issues: board.issues, allotted: budget };
}

export function bundledDigest(board: Board, lang: Locale, cap: number) {
  const packet = publishBundle(board, cap, lang);
  const bytes = Buffer.from(packet.displayable.map(row => JSON.stringify(row)).join("\n") + (packet.displayable.length ? "\n" : ""));
  if (bytes.length !== packet.bytes) {
    throw new Error("inconsistent printed byte count");
  }
  return { bundle: packet, byteDigest: hash(bytes) };
}
