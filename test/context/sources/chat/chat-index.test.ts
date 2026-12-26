import { describe, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { all, one } from "../../../../src/core/db.ts";
import { chunkSource } from "../../../../src/context/sources/chunk.ts";
import { sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { textIndex } from "../../../../src/context/search/text-index.ts";
import { terms } from "../../../../src/context/search/tokenize.ts";
import { persistChatMessages, type LarkMessage } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import type { App } from "../../../../src/core/app.ts";

type ChunkRow = { id: number; ord: number; kind: string; title: string; path: string; line_start: number; line_end: number; text: string };
const chunks = (app: App, id: string) => all<ChunkRow>(app.db, "select id, ord, kind, title, path, line_start, line_end, text from chunks where source_id = ? order by ord", id);
const shape = (rows: { kind: string; title: string; path: string; lineStart: number; lineEnd: number; text: string }[]) => rows.map((c) => [c.kind, c.title, c.path, c.lineStart, c.lineEnd, c.text]);
const asChunks = (rows: ChunkRow[]) => shape(rows.map((r) => ({ ...r, lineStart: r.line_start, lineEnd: r.line_end })));

describe("a chat's index after it grows", () => {
  // Letters only: the tokenizer splits digits off a word.
  const tag = (i: number) => "wq" + [...String(i)].map((d) => "abcdefghij"[Number(d)]).join("");
  const line = (i: number, word = tag(i)) => `[2026-11-01 10:00] 小王: ${word} (om_${i})`;
  const store = (app: App, lines: string[], extra: Partial<Parameters<typeof upsertSource>[1]> = {}) =>
    upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_grow", title: "成长群", text: lines.join("\n"), meta: { chatId: "oc_grow" }, ...extra });
  const full = (lines: string[], title = "成长群") => shape(chunkSource("chat", "lark:oc_grow", title, lines.join("\n")).chunks);

  it("keeps the windows that did not change and ends with what a full rebuild makes", async () => {
    const app = await testApp();
    let lines = Array.from({ length: 57 }, (_, i) => line(i));
    const { id } = await store(app, lines);
    const first = await chunks(app, id);
    expect(asChunks(first)).toEqual(full(lines));
    // Appends, one at a time and a batch, as messages arrive.
    for (const n of [1, 1, 3, 17, 40]) {
      const before = await chunks(app, id);
      lines = [...lines, ...Array.from({ length: n }, (_, k) => line(lines.length + k))];
      await store(app, lines);
      const after = await chunks(app, id);
      expect(asChunks(after)).toEqual(full(lines));
      // Every window that was full before is the same row (its vector and full-text entry kept).
      const kept = before.filter((c) => c.line_end - c.line_start === 23);
      for (const c of kept) expect(after.find((a) => a.ord === c.ord)?.id).toBe(c.id);
    }
    // A line rewritten in the middle (an edited message, a reaction): only the windows holding it change.
    const before = await chunks(app, id);
    lines[30] = line(30, "zzedited");
    await store(app, lines, { previousText: await sourceText(app, id) });
    const after = await chunks(app, id);
    expect(asChunks(after)).toEqual(full(lines));
    const touched = after.filter((c) => c.line_start <= 31 && c.line_end >= 31).map((c) => c.ord);
    expect(touched.length).toBeGreaterThan(0);
    for (const c of after) if (!touched.includes(c.ord)) expect(c.id).toBe(before.find((b) => b.ord === c.ord)?.id);
    // The full-text index follows: the old word is gone, the new one finds a chunk that exists.
    expect(await (await textIndex(app)).query("chunk", { terms: terms(tag(30)), limit: 10 })).toEqual([]);
    const hits = (await (await textIndex(app)).query("chunk", { terms: terms("zzedited"), limit: 10 })).map((h) => Number(h.id)).sort();
    expect(hits).toEqual(after.filter((c) => touched.includes(c.ord)).map((c) => c.id).sort());
    expect((await (await textIndex(app)).query("chunk", { terms: terms(tag(lines.length - 1)), limit: 10 })).length).toBeGreaterThan(0);
  });

  it("handles blank windows, a wrong hint, a shrink and a new title by matching the full rebuild", async () => {
    const app = await testApp();
    let lines = [...Array.from({ length: 22 }, (_, i) => line(i)), ...Array(30).fill(""), line(99)];
    const { id } = await store(app, lines);
    expect(asChunks(await chunks(app, id))).toEqual(full(lines));
    lines = [...lines, ...Array(5).fill(""), line(100)];
    await store(app, lines, { previousText: "not what is stored" });
    expect(asChunks(await chunks(app, id))).toEqual(full(lines));
    lines = lines.slice(0, 30);
    await store(app, lines);
    expect(asChunks(await chunks(app, id))).toEqual(full(lines));
    lines = [...lines, line(200)];
    await store(app, lines, { title: "改名后的群" });
    expect(asChunks(await chunks(app, id))).toEqual(full(lines, "改名后的群"));
  });
});

describe("captured messages placed without reading the chat whole", () => {
  const T = Date.UTC(2026, 10, 10, 2);
  const msg = (id: string, at: number, text = id): LarkMessage => ({ message_id: id, chat_id: "oc_place", msg_type: "text", content: text, create_time: String(at), sender: { id: "ou_a", name: "小王" } });
  const save = (messages: LarkMessage[], app: App) => persistChatMessages(app, { chatId: "oc_place", spaceId: "personal", name: "放置群", messages });
  const lineOf = (app: App, id: string) => one<{ source_id: string; line: number }>(app.db, "select source_id, line from lark_messages where message_id = ?", id);

  it("rewrites a replayed message at its line, appends new ones, and keeps the chunks around them", async () => {
    const app = await testApp();
    const id = (await save(Array.from({ length: 60 }, (_, i) => msg(`om_${i}`, T + i * 1000)), app)).id!;
    const full = async () => shape(chunkSource("chat", "lark:oc_place", "放置群", await sourceText(app, id)).chunks);
    const before = await chunks(app, id);
    await save([msg("om_5", T + 5000, "改过的第六条")], app);
    const lines = (await sourceText(app, id)).split("\n");
    expect(lines).toHaveLength(60);
    expect(lines[5]).toContain("改过的第六条");
    expect(await lineOf(app, "om_5")).toEqual({ source_id: id, line: 6 });
    expect(asChunks(await chunks(app, id))).toEqual(await full());
    expect((await chunks(app, id)).at(-1)!.id).toBe(before.at(-1)!.id);
    const r = await save([msg("om_new", T + 99_000)], app);
    expect(r).toMatchObject({ id, status: "updated" });
    expect(await lineOf(app, "om_new")).toEqual({ source_id: id, line: 61 });
    expect((await sourceText(app, id)).split("\n")).toHaveLength(61);
    expect(asChunks(await chunks(app, id))).toEqual(await full());
    // The same messages again change nothing.
    expect((await save([msg("om_new", T + 99_000)], app)).status).toBe("unchanged");
  });

  it("finds a line written as text only, older than the stored rows, and reuses it", async () => {
    const app = await testApp();
    const id = (await save([msg("om_a", T)], app)).id!;
    // A line kept before rows were (or whose row write failed), in the middle of the chat.
    await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_place", title: "放置群", meta: { chatId: "oc_place" },
      text: `${await sourceText(app, id)}\n[2026-11-09 10:00] 小王: 旧的一行 (om_old)\n[2026-11-10 10:01] 小王: 后来的 (om_b)` });
    await save([msg("om_old", T - 86_400_000, "旧的一行")], app);
    expect(await lineOf(app, "om_old")).toEqual({ source_id: id, line: 2 });
    expect((await sourceText(app, id)).split("\n")).toHaveLength(3);
    // A newer message whose line made it in but whose row did not: found at the tail.
    await save([msg("om_b", T + 60_000, "后来的")], app);
    expect(await lineOf(app, "om_b")).toEqual({ source_id: id, line: 3 });
    expect((await sourceText(app, id)).split("\n")).toHaveLength(3);
  });
});
