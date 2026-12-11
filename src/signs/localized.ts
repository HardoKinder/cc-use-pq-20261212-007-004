import { type Item, recordKey, type Caption, type Proof, type Locale, type Event } from "../program/events.js";
import { type Program, typed, origins } from "../program/intake.js";
import { hash } from "../stream/framing.js";

export const LANGUAGES = ["zh", "en", "yue"] as const;
export const captionHash = (text: string) => hash(Buffer.from(text.normalize("NFC"), "utf-8"));
export type CaptionStatus = "pending" | "contested" | "approved" | "returned" | "stale" | "same-editor";

export interface Localization {
  locale: Locale;
  status: CaptionStatus;
  text: string | null;
  auditor: string | null;
  origins: Proof[];
}

export function localeReview(data: Program, entry: Event, requested: Locale): Localization {
  const state: Localization = { locale: requested, status: "pending", text: null, auditor: null, origins: [] };
  const scope = { area: entry.area, display: entry.display, revision: entry.revision, locale: requested };
  const c = recordKey({ ...scope, kind: "caption", text: "", author: "" });
  const r = recordKey({ ...scope, kind: "review", reviewer: "", result: "return", textHash: "" });
  const rejected = [...data.conflicting.get(c) ?? [], ...data.conflicting.get(r) ?? []];
  if (rejected.length) {
    return { ...state, status: "contested", origins: origins(rejected.flatMap(item => item.origins)) };
  }
  const draft = data.accepted.get(c);
  const approval = data.accepted.get(r);
  if (draft?.record.kind !== "caption" || approval?.record.kind !== "review") {
    return { ...state, origins: origins([...(draft?.origins ?? []), ...(approval?.origins ?? [])]) };
  }
  const history = origins([...draft.origins, ...approval.origins]);
  if (approval.record.reviewer === draft.record.author) {
    return { ...state, status: "same-editor", origins: history };
  }
  if (approval.record.textHash !== captionHash(draft.record.text)) {
    return { ...state, status: "stale", origins: history };
  }
  if (approval.record.result === "return") {
    return { ...state, status: "returned", auditor: approval.record.reviewer, origins: history };
  }
  return { ...state, status: "approved", text: draft.record.text, auditor: approval.record.reviewer, origins: history };
}

export function captionHistory(data: Program, area: string, display: string) {
  const listed = typed(data, area, "event").filter(row => row.record.display === display);
  const missing = Array.from(data.conflicting.entries()).filter(([key]) => key.startsWith(area + "/event/" + display + "/"));
  const accepted = listed.map(item => ({ revision: item.record.revision, contested: false,
    state: LANGUAGES.map(lang => localeReview(data, item.record, lang)), origin: item.origins }));
  return [...accepted, ...missing.map(([, group]) => ({
    revision: group[0].record.revision, contested: true, state: [],
    origin: origins(group.flatMap(row => row.origins)) }))].sort((a, b) => a.revision - b.revision);
}

export function compareLanguages(data: Program, area: string, first: Locale, second: Locale, limit: number) {
  if (first === second || !Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new RangeError("select two languages and a valid result cap");
  }
  const records = typed(data, area, "event").toSorted((a, b) => a.record.display.localeCompare(b.record.display, "en")
    || a.record.revision - b.record.revision);
  const available: Array<{ display: string; revision: number; first: Localization; second: Localization }> = [];
  const missing: typeof available = [];
  for (const item of records) {
    const left = localeReview(data, item.record, first);
    const right = localeReview(data, item.record, second);
    const record = { display: item.record.display, revision: item.record.revision, first: left, second: right };
    (left.status === "approved" && right.status === "approved" ? available : missing).push(record);
  }
  return { area, first, second, complete: available.length, incomplete: missing.length,
    available: available.slice(0, limit), missing: missing.slice(0, limit) };
}
