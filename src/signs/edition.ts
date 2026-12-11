import { cleanText, fingerprint, id, integer, locale, revision, time, values, type Proof } from "../program/events.js";
import { type Program, orderProof } from "../program/intake.js";
import { assembleBoard, type Board, type PublicNotice } from "./boards.js";
import { FRAME_BUDGET, hash } from "../stream/framing.js";

interface Body {
  area: string;
  revision: number;
  from: number;
  to: number;
  name: string;
  locales: Board["locales"];
  notices: PublicNotice[];
}
export interface Edition extends Body {
  type: "route-board/1";
  digest: string;
}

function digest(body: Body) {
  return hash(Buffer.from(JSON.stringify(body), "utf-8"));
}

export function publishBoard(data: Board) {
  const { area, revision, from, to, name, locales, notices, unavailable, issues } = data;
  if (!name || !notices.length || unavailable.length || issues.length) {
    return null;
  }
  const body = { area, revision, from, to, name, locales, notices };
  const document: Edition = { type: "route-board/1", ...body, digest: digest(body) };
  if (Buffer.byteLength(JSON.stringify(document)) > 8 * 1024 * 1024) {
    throw new RangeError("public edition exceeds archive budget");
  }
  return readEdition(document);
}

function proof(raw: unknown): Proof {
  const row = values(raw, ["source", "ordinal", "from", "to", "payloadHash"]);
  const from = integer(row.from, 0, FRAME_BUDGET.bytes - 1, "first byte");
  return { source: id(row.source), ordinal: integer(row.ordinal, 1, FRAME_BUDGET.records, "ordinal"),
    from, to: integer(row.to, from + 1, FRAME_BUDGET.bytes, "last byte"), payloadHash: fingerprint(row.payloadHash) };
}

function notice(input: unknown): PublicNotice {
  const raw = values(input, ["display", "revision", "stop", "start", "end", "requested", "language", "text", "fallback", "witnesses"]);
  const start = time(raw.start);
  const end = integer(raw.end, start + 1, 43200, "notice end");
  const requested = locale(raw.requested);
  const language = locale(raw.language);
  if (raw.fallback !== (language !== requested) || raw.fallback && language !== "zh") {
    throw new RangeError("invalid fallback declaration");
  }
  if (!Array.isArray(raw.witnesses) || !raw.witnesses.length || raw.witnesses.length > 1024) {
    throw new RangeError("invalid witness range");
  }
  const witnesses = raw.witnesses.map(proof);
  if (witnesses.some((p, i) => i !== 0 && orderProof(witnesses[i - 1], p) >= 0)) {
    throw new RangeError("witness list is not sorted and unique");
  }
  return { display: id(raw.display), revision: revision(raw.revision), stop: id(raw.stop), start, end,
    requested, language, text: cleanText(raw.text), fallback: raw.fallback, witnesses };
}

export function readEdition(raw: unknown): Edition {
  const row = values(raw, ["type", "area", "revision", "from", "to", "name", "locales", "notices", "digest"]);
  const from = time(row.from);
  const to = integer(row.to, from + 1, 43200, "edition end");
  if (row.type !== "route-board/1" || !Array.isArray(row.locales) || !row.locales.length || row.locales.length > 3
      || !Array.isArray(row.notices) || !row.notices.length || row.notices.length > 4096) {
    throw new RangeError("edition schema or size invalid");
  }
  const locales = row.locales.map(locale);
  if (locales.some((x, i) => i > 0 && x <= locales[i - 1])) {
    throw new RangeError("duplicate or unordered language");
  }
  const notices = row.notices.map(notice);
  const keys = new Set<string>();
  for (const item of notices) {
    const key = item.display + "/" + item.requested;
    if (!locales.includes(item.requested) || item.start >= to || item.end <= from || keys.has(key)) {
      throw new RangeError("out of scope or duplicate notice");
    }
    keys.add(key);
  }
  const body = { area: id(row.area), revision: revision(row.revision), from, to, name: cleanText(row.name), locales, notices };
  const fingerprinted = fingerprint(row.digest);
  if (digest(body) !== fingerprinted) {
    throw new RangeError("edition fingerprint does not verify");
  }
  return { type: row.type, ...body, digest: fingerprinted };
}

export function verifyBoard(data: Program, raw: unknown) {
  let saved;
  try {
    saved = readEdition(raw);
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    return { verified: false as const, reason: error.message };
  }
  const current = assembleBoard(data, saved.area, saved.revision, saved.from, saved.to, saved.locales);
  const latest = publishBoard(current);
  return latest?.digest === saved.digest ? { verified: true as const } :
    { verified: false as const, reason: latest ? "current witness set differs" : "edition depends on an unresolved programme" };
}
