import { all } from "../../core/db.ts";
import { json } from "../../core/util.ts";
import { matchedAsk } from "../search/asks.ts";
import { searchRows } from "../search/read-process.ts";
import { type IndexRow, registerSearchKind } from "../search/rows/kinds.ts";

type MemoryRow = { id: string; space_id: string; kind: string; subject: string; content: string; status: string; asks: string | null; tags: string | null; created_at: string };

registerSearchKind({
  kind: "memory",
  versions: "select id, '1:' || status || ':' || space_id || ':' || updated_at version from memories",
  type: "memory", label: "记忆", meaning: "记忆语义", lead: true,
  open: async (app, found, { query, history }) => new Map((await searchRows<MemoryRow>(app, "memories.open",
    `select id,space_id,kind,subject,content,status,asks,tags,created_at from memories where id in (select value from json_each(?)) ${history ? "" : "and status = 'active'"}`, JSON.stringify([...found.keys()])))
    .map(m => {
      const at = found.get(m.id);
      return [m.id, { type: "memory", id: m.id, spaceId: m.space_id, title: m.subject || m.kind, path: m.kind, snippet: m.content, status: m.status,
        ...(at?.part === "ask" && at.text ? { matchedAsk: at.text } : matchedAsk(m.asks ?? undefined, query)) }];
    })),
  items: async (app, ids) => (await all<MemoryRow>(app.db,
    "select id,space_id,kind,subject,content,status,asks,tags,created_at from memories where id in (select value from json_each(?))", JSON.stringify(ids))).map(m => ({
    id: m.id, kind: "memory", spaceId: m.space_id, live: m.status === "active", at: m.created_at, title: m.subject,
    rows: [
      { part: "body", text: m.content, also: json<string[]>(m.tags, []).join(" ") },
      ...json<string[]>(m.asks, []).map((text): IndexRow => ({ part: "ask", text })),
    ],
  })),
});
