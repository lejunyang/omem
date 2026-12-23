/**
 * What is to be deleted, as the web's address says it (`#/erase?…`): the page opened again, or opened from a link the
 * assistant gave, shows the same thing. One spelling for the page (web/src/modules/erasure) and the tool
 * (context/erasure/tools/find.ts); what each kind covers is worked out in context/erasure/scope.ts.
 */
export type EraseScope =
  | { kind: "sources"; sources: { id: string; from?: number; to?: number; chat?: true }[] }
  | { kind: "chat"; source: string }
  | { kind: "messages"; source: string; messages: string[] }
  | { kind: "period"; from: string; to: string; chat?: string }
  | { kind: "person"; person: string };

/** `src=<id>,<id>:3-9,<id>:all` (`all`: the whole conversation), `chat=<id>[&messages=…|&from=…&to=…]`, `from=…&to=…`, `person=…`. */
export function scopeQuery(s: EraseScope): Record<string, string> {
  if (s.kind === "sources") return { src: s.sources.map((x) => (x.chat ? `${x.id}:all` : x.from ? `${x.id}:${x.from}${x.to && x.to !== x.from ? `-${x.to}` : ""}` : x.id)).join(",") };
  if (s.kind === "chat") return { chat: s.source };
  if (s.kind === "messages") return { chat: s.source, messages: s.messages.join(",") };
  if (s.kind === "period") return { ...(s.chat ? { chat: s.chat } : {}), from: s.from, to: s.to };
  return { person: s.person };
}

/** Back from an address; null when it names nothing. */
export function scopeFrom(query: Record<string, unknown>): EraseScope | null {
  const { src, chat, messages, from, to, person } = Object.fromEntries(Object.entries(query).filter(([, v]) => typeof v === "string" && v)) as Record<string, string | undefined>;
  if (src) return { kind: "sources", sources: src.split(",").filter(Boolean).map((x) => {
    const [id, at] = x.split(":"), lines = /^(\d+)(?:-(\d+))?$/.exec(at ?? "");
    return { id, ...(at === "all" ? { chat: true as const } : lines ? { from: Number(lines[1]), to: Number(lines[2] ?? lines[1]) } : {}) };
  }) };
  if (from && to) return { kind: "period", from, to, ...(chat ? { chat } : {}) };
  if (chat) return messages ? { kind: "messages", source: chat, messages: messages.split(",") } : { kind: "chat", source: chat };
  return person ? { kind: "person", person } : null;
}

export const eraseHref = (s: EraseScope) => `#/erase?${new URLSearchParams(scopeQuery(s))}`;
