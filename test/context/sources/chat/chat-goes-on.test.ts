import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { coveredAs } from "../../../../src/adapters/channels/lark/messages/covered.ts";
import { rebuildChat, repairChats } from "../../../../src/adapters/channels/lark/messages/lark-chat-rebuild.ts";
import { persistChatMessages, type LarkMessage } from "../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { moveSource } from "../../../../src/context/sources/intake/archive.ts";
import { appendToSource, getSource, sourceText, upsertSource, WrittenElsewhere } from "../../../../src/context/sources/store.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import type { CaptureScope } from "../../../../src/kernel/identity/capture/rules.ts";
import { testApp } from "../../../helpers.ts";

/** 群聊被移走以后又来新消息：接在移走的那份后面，或者另存一份，都不能把已有的正文盖掉。盖掉过的，按消息重新拼出来。 */
const app = testApp();
createUser(app, { id: "lin", name: "小林" });
createSpace(app, { id: "project-a", name: "项目 A", kind: "project" });
addMember(app, "project-a", "lin", "editor");
afterAll(() => app.db.close());
afterEach(() => new Promise<void>((r) => setImmediate(r)));

let round = 0, chat = "";
beforeEach(() => { chat = `oc_goes${++round}`; });
const id = (n: number) => `om_${round}g${n}`;
const say = (n: number, text = `第 ${n} 条`, more: Partial<LarkMessage> = {}): LarkMessage => ({ message_id: id(n), chat_id: chat, msg_type: "text", content: text, create_time: String(Date.UTC(2026, 11, 1, 2) + n * 60_000), sender: { id: "ou_wang", name: "小王" }, ...more });
const put = (user: "lin" | undefined, messages: LarkMessage[], scope?: CaptureScope, archive?: string) =>
  persistChatMessages(app, { chatId: chat, spaceId: user ? "personal-lin" : "personal", name: "项目 A 群", chat: { mode: "group", kind: "group" }, messages, ...(user ? { userId: user } : {}), ...(scope ? { scope } : {}), ...(archive ? { archive } : {}) }).id!;
const copies = () => all<{ id: string; space: string }>(app.db, `select id, space_id "space" from sources where uri = ? and deleted_at is null order by captured_at, id`, `lark:${chat}`);
const numbers = (source: string) => [...sourceText(app, source).matchAll(/\(om_\d+g(\d+)\)$/gm)].map((m) => Number(m[1]));
/** 每条消息记着的行号，和正文里它所在的那一行对得上。 */
const placed = (source: string) => {
  const lines = sourceText(app, source).split("\n");
  return all<{ m: string; line: number }>(app.db, "select message_id m, line from lark_message_lines where source_id = ?", source).every((r) => lines[r.line - 1]?.endsWith(`(${r.m})`));
};

describe("移走以后又来新消息", () => {
  for (const mode of ["ai", "rule", "binding", "manual"] as const) {
    it(`成员说过可以给团队的群，按 ${mode} 归过去以后接着往那份后面写`, () => {
      const old = put("lin", [say(1), say(2), say(3)], "shared");
      moveSource(app, old, "project-a", "试", mode);
      expect(put("lin", [say(3), say(4)], "shared")).toBe(old);
      expect(numbers(old)).toEqual([1, 2, 3, 4]);
      expect(placed(old)).toBe(true);
      expect(copies()).toEqual([{ id: old, space: "project-a" }]);
    });
    it(`主人的群按 ${mode} 归到团队以后，又说留在自己这里：另存一份，团队那份不动`, () => {
      const old = put(undefined, [say(1), say(2)]);
      moveSource(app, old, "project-a", "试", mode);
      const own = put(undefined, [say(3)], "mine");
      put(undefined, [say(4)], "mine");
      expect([numbers(old), numbers(own)]).toEqual([[1, 2], [3, 4]]);
      expect(getSource(app, own).spaceId).toBe("personal");
    });
  }
  it("被归到别人个人空间的，新消息不往那里写", () => {
    const old = put("lin", [say(1), say(2)], "shared");
    moveSource(app, old, "personal", "试", "fallback");
    const own = put("lin", [say(3)], "shared");
    expect([numbers(old), numbers(own), getSource(app, own).spaceId]).toEqual([[1, 2], [3], "personal-lin"]);
  });
  it("补历史的那个月也是", () => {
    const old = put("lin", [say(1), say(2)], "shared", "2026-12");
    moveSource(app, old, "project-a", "试", "ai");
    put("lin", [say(3)], "shared", "2026-12");
    expect(numbers(old)).toEqual([1, 2, 3]);
  });
  it("别的渠道往后接的也是；写到没读过的那份上会报出是哪一份", () => {
    const add = (space: string, line: string) => appendToSource(app, { spaceId: space, kind: "chat", uri: `im:${chat}`, title: "项目 A 群", archive: true, lines: [line] });
    const old = add("personal", "第 1 句").id;
    moveSource(app, old, "project-a", "试", "ai");
    expect(add("personal", "第 2 句")).toMatchObject({ id: old, appendedFrom: 2 });
    expect(sourceText(app, old)).toBe("第 1 句\n第 2 句");
    expect(() => upsertSource(app, { spaceId: "project-a", kind: "chat", uri: `im:${chat}`, title: "项目 A 群", text: "第 3 句", goesOn: null })).toThrow(WrittenElsewhere);
    expect(sourceText(app, old)).toBe("第 1 句\n第 2 句");
  });
});

describe("按消息重新拼出正文", () => {
  /** 只剩最后一批，行号也是那一批自己的。 */
  const lose = (source: string, last: number) => {
    const line = sourceText(app, source).split("\n").find((l) => l.endsWith(`(${id(last)})`))!;
    const s = getSource(app, source);
    upsertSource(app, { spaceId: s.spaceId, kind: "chat", uri: s.uri, title: s.title, text: line, meta: s.meta });
    run(app.db, "update lark_message_lines set line = 1 where source_id = ?", source);
    run(app.db, "update lark_messages set line = 1 where source_id = ?", source);
  };
  it("和盖掉以前一字不差：顺序、引用、机器人、话题、换行；先列出来，要改才改", async () => {
    const source = put(undefined, [say(1, "对账口径先按发货算\n还是按订单算"), say(2, "按订单", { reply_to: id(1) }), say(3, "日报已生成", { sender: { id: "cli_bot", name: "日报", sender_type: "app" } }), say(4, "收到", { thread_id: "omt_1" }), say(5, "{不是 JSON")]);
    const was = sourceText(app, source);
    lose(source, 5);
    expect(await repairChats(app, {})).toEqual({ applied: false, found: [{ id: source, space: "personal", messages: 5, lines: 1 }] });
    expect(numbers(source)).toEqual([5]);
    expect(await repairChats(app, { id: source, apply: true })).toMatchObject({ applied: true, found: [{ id: source, now: 5 }] });
    expect(sourceText(app, source)).toBe(was);
    expect(placed(source)).toBe(true);
    expect((await repairChats(app, {})).found).toEqual([]);
    put(undefined, [say(6)]);
    expect(numbers(source)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(getSource(app, source).meta.appendedFrom).toBe(6);
  });
  it("收的时候处理过的几行，照处理过的写，引用它的也是", () => {
    const source = put(undefined, [say(1, "密码是 abc123"), say(2, "收到", { reply_to: id(1) }), say(3)]);
    lose(source, 3);
    run(app.db, "update lark_message_lines set redactions = ? where source_id = ? and message_id = ?", coveredAs(app, "密码是 ［已打码］"), source, id(1));
    expect(rebuildChat(app, source)).toEqual({ lines: 3 });
    const text = sourceText(app, source);
    expect(text).not.toContain("abc123");
    expect(text.match(/［已打码］/g)).toHaveLength(2);
  });
  it("有一行对不上任何保存的消息：不动", () => {
    const source = put(undefined, [say(1), say(2), say(3)]);
    lose(source, 3);
    const s = getSource(app, source);
    upsertSource(app, { spaceId: s.spaceId, kind: "chat", uri: s.uri, title: s.title, text: `[早先] 小王: 没有编号的一句\n${sourceText(app, source)}`, meta: s.meta });
    const was = sourceText(app, source);
    expect(rebuildChat(app, source)).toBeNull();
    expect(sourceText(app, source)).toBe(was);
    run(app.db, "update sources set deleted_at = '2026-12-24T00:00:00Z' where id = ?", source);
  });
  it("四千多条长消息拼一次，用时写出来", () => {
    const body = "告警详情 ".repeat(680), many = Array.from({ length: 4800 }, (_, i) => say(i + 1, `${body}${i}`));
    const source = put(undefined, many);
    lose(source, 4800);
    const t = performance.now(), r = rebuildChat(app, source), ms = Math.round(performance.now() - t);
    console.log(`rebuild ${one<{ n: number }>(app.db, "select length(text) n from sources where id = ?", source)!.n} chars in ${ms} ms`);
    expect(r).toEqual({ lines: 4800 });
  }, 120_000);
});
