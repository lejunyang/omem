import { describe, expect, it } from "vitest";
import { testApp } from "../../../helpers.ts";
import { one, run } from "../../../../src/core/db.ts";
import { CHAT_CUT, chunkSource } from "../../../../src/context/sources/chunk.ts";
import { sourceText, upsertSource } from "../../../../src/context/sources/store.ts";
import { textIndex } from "../../../../src/context/search/text-index.ts";
import { terms } from "../../../../src/context/search/tokenize.ts";
import { EMBED_CHARS } from "../../../../src/context/search/vectors/embed-limit.ts";
import { pack } from "../../../../src/context/search/vectors/vector-codec.ts";
import { persistChatMessages, type LarkMessage } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import type { App } from "../../../../src/core/app.ts";
import { cutAsBefore, cutOf, line, segments, tag, talk, uncovered, type Segment } from "./chat-lines.ts";

const shape = (rows: { kind: string; title: string; path: string; lineStart: number; lineEnd: number; text: string }[]) => rows.map((c) => [c.kind, c.title, c.path, c.lineStart, c.lineEnd, c.text]);
const asChunks = (rows: Segment[]) => shape(rows.map((r) => ({ ...r, lineStart: r.line_start, lineEnd: r.line_end })));
const VECTOR = pack(new Float32Array([1, 0]));
const embed = (app: App, id: string) => run(app.db, "update chunks set embedding = ? where source_id = ?", VECTOR, id);
const found = async (app: App, word: string) => (await (await textIndex(app)).query("chunk", { terms: terms(word), limit: 20 })).map((h) => Number(h.id)).sort((a, b) => a - b);
/** In the order of the lines, none longer than what is embedded, no line left out; what is there says what the chat says. */
function sound(rows: Segment[], lines: string[], longest = EMBED_CHARS) {
  for (const [i, c] of rows.entries()) {
    expect(`${c.title}\n${c.text}`.length).toBeLessThanOrEqual(longest);
    if (i) expect(c.line_start).toBeGreaterThanOrEqual(rows[i - 1].line_start);
    if (c.line_end > c.line_start) expect(c.text).toBe(lines.slice(c.line_start - 1, c.line_end).join("\n"));
    else expect(lines[c.line_start - 1]).toContain(c.text);
  }
  expect(uncovered(lines, rows)).toEqual([]);
}

describe("a chat's index after it grows", () => {
  const store = (app: App, lines: string[], extra: Partial<Parameters<typeof upsertSource>[1]> = {}) =>
    upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_grow", title: "成长群", text: lines.join("\n"), meta: { chatId: "oc_grow" }, ...extra });
  const full = (lines: string[], title = "成长群") => shape(chunkSource("chat", "lark:oc_grow", title, lines.join("\n")).chunks);

  it("cuts the last segment again and keeps the others with their vectors, as a full rebuild would have them", async () => {
    const app = await testApp();
    let lines = talk(60);
    const { id } = await store(app, lines);
    expect(asChunks(await segments(app, id))).toEqual(full(lines));
    expect(await cutOf(app, id)).toBe(CHAT_CUT);
    // One at a time and in batches, as messages arrive.
    for (const n of [1, 1, 3, 40, 1]) {
      await embed(app, id);
      const before = await segments(app, id);
      lines = [...lines, ...talk(n, lines.length)];
      await store(app, lines);
      const after = await segments(app, id);
      expect(asChunks(after)).toEqual(full(lines));
      expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
      expect(await found(app, tag(lines.length - 1))).toEqual(after.filter((c) => c.text.includes(tag(lines.length - 1))).map((c) => c.id).sort((a, b) => a - b));
    }
    expect(await cutOf(app, id)).toBe(CHAT_CUT);
  });

  it("cuts only the segments an edited message is in", async () => {
    const app = await testApp();
    const lines = talk(200), { id } = await store(app, lines);
    for (const [at, words] of [[77, "，改成先查订单再退款。"], [77, "，这一句说的是退款流程。".repeat(40)], [77, "，这一句说的是退款流程。".repeat(400)], [77, "已删除"], [0, "，开头这一句"], [199, "，最后这一句"]] as const) {
      await embed(app, id);
      const before = await segments(app, id), was = lines[at];
      lines[at] = `${line(at)}${words}`;
      await store(app, lines, { previousText: await sourceText(app, id) });
      const after = await segments(app, id), touched = before.filter((c) => c.line_start <= at + 1 && c.line_end >= at + 1);
      sound(after, lines);
      for (const c of before) if (!touched.includes(c)) expect(after.find((a) => a.id === c.id)).toEqual(c);
      for (const c of after) if (!before.some((b) => b.id === c.id)) expect([c.line_start >= touched[0].line_start, c.line_end <= touched.at(-1)!.line_end]).toEqual([true, true]);
      // Nowhere what it said before.
      if (!lines[at].includes(was)) expect(after.some((c) => c.text.includes(was))).toBe(false);
      expect(await found(app, tag(at))).toEqual(after.filter((c) => c.text.includes(tag(at))).map((c) => c.id).sort((a, b) => a - b));
    }
    expect(await cutOf(app, id)).toBe(CHAT_CUT);
  });

  it("follows edits and new messages that come together", async () => {
    const app = await testApp();
    let lines = talk(60);
    const { id } = await store(app, lines);
    for (let round = 1; round <= 8; round++) {
      const edits = [round * 31 % lines.length, round * 53 % lines.length, lines.length - 1];
      lines = lines.map((l, i) => (edits.includes(i) ? line(i, `，第 ${round} 次改。`.repeat((round * 17) % 60)) : l)).concat(talk(round % 4, lines.length));
      await store(app, lines);
      sound(await segments(app, id), lines);
    }
  });

  it("handles blank stretches, a wrong hint, a shrink and a new title by matching the full rebuild", async () => {
    const app = await testApp();
    let lines = [...talk(22), ...Array(30).fill(""), line(99)];
    const { id } = await store(app, lines);
    expect(asChunks(await segments(app, id))).toEqual(full(lines));
    lines = [...lines, ...Array(5).fill(""), line(100)];
    await store(app, lines, { previousText: "not what is stored" });
    expect(asChunks(await segments(app, id))).toEqual(full(lines));
    // Words where there were none.
    lines[30] = line(30);
    await store(app, lines);
    expect(asChunks(await segments(app, id))).toEqual(full(lines));
    // A file that ends with an empty line, and goes on from there.
    lines = [...lines, ""];
    await store(app, lines);
    lines = [...lines.slice(0, -1), line(101), ""];
    await store(app, lines);
    expect(asChunks(await segments(app, id))).toEqual(full(lines));
    lines = lines.slice(0, 20);
    await store(app, lines);
    expect(asChunks(await segments(app, id))).toEqual(full(lines));
    lines = [...lines, line(200)];
    await store(app, lines, { title: "改名后的群" });
    expect(asChunks(await segments(app, id))).toEqual(full(lines, "改名后的群"));
  });

  it("leaves one of an earlier cut as it was but for what changed, for the background to cut again", async () => {
    const app = await testApp();
    let lines = talk(130);
    const { id } = await store(app, lines);
    await cutAsBefore(app, id, VECTOR);
    const before = await segments(app, id);
    expect(before.map((c) => c.line_start)).toEqual([1, 21, 41, 61, 81, 101, 121]);
    lines = [...lines, line(130)];
    await store(app, lines);
    const grown = await segments(app, id);
    expect(grown.slice(0, 6)).toEqual(before.slice(0, 6));
    expect(uncovered(lines, grown)).toEqual([]);
    for (const c of grown.slice(6)) expect([c.title.length + 1 + c.text.length <= EMBED_CHARS, c.line_end > before[5].line_end]).toEqual([true, true]);
    lines[50] = line(50, "，改过的这一句");
    await store(app, lines);
    const edited = await segments(app, id);
    expect(uncovered(lines, edited)).toEqual([]);
    expect(edited.map((c) => c.line_start)).toEqual(edited.map((c) => c.line_start).sort((a, b) => a - b));
    for (const c of [0, 1, 3, 4, 5]) expect(edited.find((e) => e.id === before[c].id)).toMatchObject({ text: before[c].text, embedded: 1 });
    expect(edited.some((e) => e.id === before[2].id)).toBe(false);
    expect(await cutOf(app, id)).toBe(0);
  });
});

describe("captured messages placed without reading the chat whole", () => {
  const T = Date.UTC(2026, 10, 10, 2);
  const msg = (id: string, at: number, text = id): LarkMessage => ({ message_id: id, chat_id: "oc_place", msg_type: "text", content: text, create_time: String(at), sender: { id: "ou_a", name: "小王" } });
  const save = (messages: LarkMessage[], app: App) => persistChatMessages(app, { chatId: "oc_place", spaceId: "personal", name: "放置群", messages });
  const lineOf = (app: App, id: string) => one<{ source_id: string; line: number }>(app.db, "select source_id, line from lark_messages where message_id = ?", id);

  it("rewrites a replayed message at its line, appends new ones, and keeps the chunks around them", async () => {
    const app = await testApp();
    const id = (await save(Array.from({ length: 160 }, (_, i) => msg(`om_${i}`, T + i * 1000)), app)).id!;
    const before = await segments(app, id);
    expect(before.length).toBeGreaterThan(3);
    await save([msg("om_5", T + 5000, "改过的第六条")], app);
    const lines = (await sourceText(app, id)).split("\n");
    expect(lines).toHaveLength(160);
    expect(lines[5]).toContain("改过的第六条");
    expect(await lineOf(app, "om_5")).toEqual({ source_id: id, line: 6 });
    const edited = await segments(app, id);
    sound(edited, lines);
    expect(edited.slice(1)).toEqual(before.slice(1));
    const r = await save([msg("om_new", T + 999_000)], app);
    expect(r).toMatchObject({ id, status: "updated" });
    expect(await lineOf(app, "om_new")).toEqual({ source_id: id, line: 161 });
    expect((await sourceText(app, id)).split("\n")).toHaveLength(161);
    const grown = await segments(app, id);
    sound(grown, (await sourceText(app, id)).split("\n"));
    expect(grown.slice(0, before.length - 1)).toEqual(edited.slice(0, -1));
    // The same messages again change nothing.
    expect((await save([msg("om_new", T + 999_000)], app)).status).toBe("unchanged");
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
