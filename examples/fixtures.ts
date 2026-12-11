import { consume, encodeFrame } from "../src/stream/framing.js";
import { openProgram } from "../src/program/intake.js";
import { captionHash } from "../src/signs/localized.js";
import type { Caption, Closure, Event, Review, Route } from "../src/program/events.js";

export const area = "peak";
export const window = [10, 120] as const;
export const layout = (values: readonly unknown[]) => Buffer.concat(values.map(encodeFrame));

export function parts(raw: Uint8Array, chunk: number) {
  const result: Uint8Array[] = [];
  for (let i = 0; i < raw.length; i += chunk) {
    result.push(raw.subarray(i, i + chunk));
  }
  return result;
}

export function project() {
  const route: Route = { kind: "route", area, revision: 1, name: "山脊艺术站", stops: ["ridge", "lake"] };
  const event: Event = { kind: "event", area, routeRevision: 1, revision: 1, display: "show",
    stop: "ridge", start: 40, end: 90 };
  const first: Caption = { kind: "caption", area, display: event.display, revision: 1, locale: "zh",
    text: "山风与陶笛 🎐", author: "writer-a" };
  const second: Caption = { ...first, locale: "en", text: "Hill walk café", author: "writer-b" };
  function audit(caption: Caption): Review {
    return { kind: "review", area, display: caption.display, revision: caption.revision, locale: caption.locale,
      textHash: captionHash(caption.text), reviewer: "editor", result: "accept" };
  }
  const c1 = audit(first);
  const c2 = audit(second);
  const closure: Closure = { kind: "closure", area, revision: 1, reason: "临时维护", section: "south-gate",
    stop: "ridge", start: 55, end: 65 };
  const routeSource = layout([route, event]);
  const captionSource = layout([first, second, c1, c2]);
  const programs = (chunk = 4096) => openProgram([
    { id: "route", data: consume("route", parts(routeSource, chunk)) },
    { id: "editors", data: consume("editors", parts(captionSource, chunk)) },
  ]);
  return { route, event, first, second, c1, c2, closure, routeSource, captionSource, programs };
}

export function program(a: unknown[], b: unknown[], chunk = 4096) {
  return openProgram([
    { id: "route", data: consume("route", parts(layout(a), chunk)) },
    { id: "editors", data: consume("editors", parts(layout(b), chunk)) },
  ]);
}
