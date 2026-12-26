import type { App } from "../../../core/app.ts";
import type { MaterialKind, MaterialMoment } from "../../../../packages/plugin-sdk/material.ts";
import { SECRET_TAGS, secretHandling } from "../../../kernel/identity/capture/secrets.ts";
import { filtersFor, type Passage } from "../../../kernel/identity/capture/filters.ts";
import type { Screened } from "../../../kernel/identity/capture/screen.ts";

/** Which way a source comes in and goes, as a check on it is told (kernel/identity/capture/screen.ts). */
type Of = { kind: string; uri: string; meta?: Record<string, unknown> | null };

/** Where it comes from, by its address and what capture wrote on it. */
export function originOf(s: Of): string {
  const via = String(s.meta?.via ?? "");
  if (s.uri.startsWith("lark:") || via.startsWith("lark") || s.meta?.documentId) return "lark";
  if (s.uri.startsWith("clip/")) return "clip";
  if (s.uri.startsWith("note/")) return "text";
  if (/^https?:/.test(s.uri)) return "web";
  return /^([a-z][\w.-]*):\S/.exec(s.uri)?.[1] ?? "upload";
}

/** What it is to a plugin; null for what omem made itself, which is not looked at. */
export function materialKind(s: Of): MaterialKind | null {
  if (originOf(s) === "clip" || s.kind === "web") return "web";
  if (s.kind === "chat") return "chat";
  if (s.kind === "event" || s.kind === "meeting" || s.kind === "note") return s.kind;
  return s.kind === "doc" || s.kind === "image" || s.kind === "code" ? "doc" : null;
}

export function passage(app: App, s: Of, at: { moment: MaterialMoment; userId: string | null; spaceId: string; team: boolean }): Passage | null {
  const kind = materialKind(s);
  return kind && { ...at, kind, from: originOf(s) };
}
/** How it is put on record: a chat by the chat, anything else by its address. */
export const aboutOf = (s: Of) => {
  const chat = s.kind === "chat" ? /^([a-z]+):([^@/]+)/.exec(s.uri) : null;
  return chat ? { channel: chat[1], kind: "chat", target: chat[2] } : { channel: originOf(s), kind: s.kind, target: s.uri };
};

/** What sharing into a space does with what goes there. `splits`: it may be changed on the way, so the original stays where it is. */
export async function sharing(app: App, at: Passage): Promise<{ asks: boolean; splits: boolean } | null> {
  const active = await filtersFor(app, at), { do: how } = secretHandling(app.config, at);
  if (!active.length && how === "none") return null;
  const changes = at.kind === "chat" ? ["redact", "text", "skip", "scope"] : ["redact", "text"];
  return { asks: how === "ask", splits: how === "mask" || active.some((f) => f.can.some((c) => changes.includes(c))) };
}

/** The labels something carries (`meta.labels`): what this look found. */
export function labelled<M extends Record<string, unknown>>(meta: M | undefined, found: Iterable<Pick<Screened, "tags">>, also: readonly string[] = []): M & { labels?: string[] } {
  const { labels: _, ...rest } = (meta ?? {}) as M & { labels?: string[] };
  const labels = [...new Set([...also, ...[...found].flatMap((f) => f.tags)])];
  return (labels.length ? { ...rest, labels } : rest) as M & { labels?: string[] };
}
export const SECRET_LABELS: readonly string[] = Object.values(SECRET_TAGS);
