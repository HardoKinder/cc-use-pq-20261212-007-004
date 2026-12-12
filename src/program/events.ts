import type { Frame } from "../stream/framing.js";

export function integer(value: unknown, low: number, high: number, context: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < low || value > high) {
    throw new RangeError("invalid " + context);
  }
  return value;
}

export function id(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(value)) {
    throw new RangeError("invalid arts programme identifier");
  }
  return value;
}

export function values<K extends string>(raw: unknown, fields: readonly K[]): Record<K, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RangeError("record must be an object");
  }
  const source = raw as Record<K, unknown>;
  if (Object.keys(source).length !== fields.length || fields.some(key => !Object.hasOwn(source, key))) {
    throw new RangeError("unexpected record shape");
  }
  return source;
}

export function cleanText(raw: unknown) {
  if (typeof raw !== "string" || raw.length === 0 || Buffer.byteLength(raw) > 480
      || /[\u0000-\u001f\u007f-\u009f]/u.test(raw)
      || [...raw].some(ch => ch.length === 1 && ch.charCodeAt(0) >= 0xd800 && ch.charCodeAt(0) <= 0xdfff)) {
    throw new RangeError("invalid display text");
  }
  return raw.normalize("NFC");
}

export type Locale = "zh" | "en" | "yue";
export type Route = {
  kind: "route";
  area: string;
  revision: number;
  name: string;
  stops: string[];
};
export type Event = {
  kind: "event";
  area: string;
  routeRevision: number;
  display: string;
  stop: string;
  start: number;
  end: number;
  revision: number;
};
export type Caption = {
  kind: "caption";
  area: string;
  display: string;
  revision: number;
  locale: Locale;
  text: string;
  author: string;
};
export type Review = {
  kind: "review";
  area: string;
  display: string;
  revision: number;
  locale: Locale;
  reviewer: string;
  textHash: string;
  result: "accept" | "return";
};
export type Closure = {
  kind: "closure";
  area: string;
  section: string;
  reason: string;
  revision: number;
  stop: string;
  start: number;
  end: number;
};
export type ProgrammeRecord = Route | Event | Caption | Review | Closure;
export type Proof = Omit<Frame, "value">;
export type Item<R extends ProgrammeRecord = ProgrammeRecord> = { record: R; origins: Proof[] };

export function locale(name: unknown): Locale {
  if (name !== "zh" && name !== "en" && name !== "yue") {
    throw new RangeError("unknown caption locale");
  }
  return name;
}

export function revision(n: unknown) {
  return integer(n, 1, 65535, "revision");
}

export function time(n: unknown) {
  return integer(n, 0, 43_200, "minute");
}

export function fingerprint(value: unknown) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) {
    throw new RangeError("invalid reference fingerprint");
  }
  return value;
}

/**
 * A payload that was already rejected during the scan. Its message is the
 * diagnostic the record would produce, so a failed parse is reported once
 * without keeping the raw JSON alive.
 */
export class InvalidRecord extends RangeError {}

export function parseRecord(raw: unknown): ProgrammeRecord {
  const kind = raw && typeof raw === "object" && Object.hasOwn(raw, "kind") ? (raw as Record<string, unknown>).kind : null;
  if (kind === "route") {
    const row = values(raw, ["kind", "area", "revision", "name", "stops"]);
    if (!Array.isArray(row.stops) || !row.stops.length || row.stops.length > 48) {
      throw new RangeError("invalid route stops");
    }
    const stops = row.stops.map(id);
    if (new Set(stops).size !== stops.length) {
      throw new RangeError("display stop appears multiple times");
    }
    return { kind, area: id(row.area), revision: revision(row.revision), name: cleanText(row.name), stops };
  }
  if (kind === "event") {
    const row = values(raw, ["kind", "area", "routeRevision", "display", "stop", "start", "end", "revision"]);
    const start = time(row.start);
    return { kind, area: id(row.area), routeRevision: revision(row.routeRevision),
      display: id(row.display), stop: id(row.stop), start, end: integer(row.end, start + 1, 43_200, "event end"),
      revision: revision(row.revision) };
  }
  if (kind === "caption") {
    const row = values(raw, ["kind", "area", "display", "revision", "locale", "text", "author"]);
    return { kind, area: id(row.area), display: id(row.display), revision: revision(row.revision),
      locale: locale(row.locale), text: cleanText(row.text), author: id(row.author) };
  }
  if (kind === "review") {
    const row = values(raw, ["kind", "area", "display", "revision", "locale", "reviewer", "textHash", "result"]);
    if (row.result !== "accept" && row.result !== "return") {
      throw new RangeError("invalid review decision");
    }
    return { kind, area: id(row.area), display: id(row.display), revision: revision(row.revision),
      locale: locale(row.locale), reviewer: id(row.reviewer), textHash: fingerprint(row.textHash), result: row.result };
  }
  if (kind === "closure") {
    const row = values(raw, ["kind", "area", "section", "reason", "revision", "stop", "start", "end"]);
    const start = time(row.start);
    return { kind, area: id(row.area), section: id(row.section), reason: cleanText(row.reason), revision: revision(row.revision),
      stop: id(row.stop), start, end: integer(row.end, start + 1, 43_200, "closure end") };
  }
  throw new RangeError("unexpected programme category");
}

export function recordKey(row: ProgrammeRecord) {
  if (row.kind === "route") {
    return row.area + "/route/" + row.revision;
  }
  if (row.kind === "closure") {
    return row.area + "/closure/" + row.section + "/" + row.revision;
  }
  const value = row.area + "/" + row.kind + "/" + row.display + "/" + row.revision;
  return row.kind === "event" ? value : value + "/" + row.locale;
}
