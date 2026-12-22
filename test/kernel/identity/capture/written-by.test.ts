// “本人说的”按人算：共用的消息行只标实例本人，成员按自己的几个 id 认。
import { rmSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { all, one, run } from "../../../../src/core/db.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser, linkIdentity } from "../../../../src/core/users.ts";
import { batchPeople } from "../../../../src/context/sources/profiles.ts";
import { appendToSource } from "../../../../src/context/sources/store.ts";
import { writtenBy } from "../../../../src/kernel/identity/chat-readers.ts";
import { chatRows } from "../../../../src/loops/flows/follow/sources.ts";
import { ownerSaid } from "../../../../src/loops/flows/follow/findings.ts";
import { chatAnsweredSince } from "../../../../src/loops/intake/listen-first-look.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

const apps: App[] = [];
afterEach(() => { for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); } });

const T0 = Date.now() - 3600_000;
/** 一个群的一份副本：本人、小林（机器人侧和采集侧两个 id）、小王各说一句。 */
function setup(spaceId: string) {
  const app = testApp(); apps.push(app);
  testLarkConfig(app).ownerOpenId = "ou_me";
  createUser(app, { id: "lin", name: "小林" });
  createSpace(app, { id: "team", name: "项目 A" });
  addMember(app, "team", "lin", "editor");
  linkIdentity(app, "lin", "lark", "ou_lin");
  run(app.db, "insert into lark_people(name,bot_open_id,cli_open_id,updated_at) values('小林','ou_lin','ou_lin_cli',?)", new Date(T0).toISOString());
  const { id } = appendToSource(app, { spaceId, kind: "chat", uri: "lark:oc_a", title: "项目 A 群", lines: ["一", "二", "三", "四"] });
  [["ou_me", "owner"], ["ou_lin", "user"], ["ou_lin_cli", "user"], ["ou_wang", "user"]].forEach(([sender, kind], i) =>
    run(app.db, "insert into lark_messages(message_id,chat_id,source_id,line,sender_id,sender_kind,sender_name,content,create_ms) values(?,?,?,?,?,?,?,?,?)",
      `om_${i + 1}`, "oc_a", id, i + 1, sender, kind, sender, `第 ${i + 1} 句`, T0 + i * 1000));
  return { app, source: one<Parameters<typeof chatRows>[2]>(app.db, "select id,kind,title,space_id,updated_at,uri,captured_at from sources where id=?", id)! };
}

it("本人和成员各认各的话，互不顶替", () => {
  const { app, source } = setup("team");
  const lines = (user: string) => {
    const w = writtenBy(app, user);
    return all<{ line: number }>(app.db, `select line from lark_messages where ${w.sql} order by line`, ...w.args).map(m => m.line);
  };
  expect(lines("owner")).toEqual([1]);
  expect(lines("lin")).toEqual([2, 3]);
  const cursor = { source_id: source.id, line: 0, source_updated_at: source.updated_at, started_at: new Date(T0 - 1000).toISOString(), seen: null } as Parameters<typeof chatRows>[3];
  const own = (user: string) => chatRows(app, user, source, cursor).map(l => [l.line, !!("owner" in l && l.owner), l.text]);
  expect(own("owner")).toEqual([[1, true, "ou_me（owner）：第 1 句"], [2, false, "ou_lin（user）：第 2 句"], [3, false, "ou_lin_cli（user）：第 3 句"], [4, false, "ou_wang（user）：第 4 句"]]);
  expect(own("lin").map(([line, mine]) => [line, mine])).toEqual([[1, false], [2, true], [3, true], [4, false]]);
  const line = (n: number) => ({ ref: `src:${source.id}#L${n}`, sourceId: source.id, from: n, to: n });
  expect([1, 2].map(n => ownerSaid(app, "owner", line(n)))).toEqual([true, false]);
  expect([1, 2].map(n => ownerSaid(app, "lin", line(n)))).toEqual([false, true]);
});

it("判断“已经在群里回了”看的是这次为谁做", () => {
  const { app } = setup("team");
  const asked = { id: "om_1", text: "进度如何", sender: "小王", topicId: null, at: new Date(T0).toISOString() } as unknown as Parameters<typeof chatAnsweredSince>[3][number];
  const since = new Date().toISOString();
  expect(chatAnsweredSince(app, "owner", "oc_a", [asked], since)).toBeNull();
  expect(chatAnsweredSince(app, "lin", "oc_a", [asked], since)).toContain("已经在群里回了");
});

it("成员自己空间里的材料，参与的人里不列 ta 自己，也不列实例本人", () => {
  const people = (space: string) => {
    const { app, source } = setup(space);
    return batchPeople(app, source.id, 1, { userId: "lin" }).map(p => `${p.id.replace("_cli", "")}：${p.said} 句`).sort();
  };
  expect(people("personal-lin")).toEqual(["ou_wang：1 句"]);
  expect(people("team")).toEqual(["ou_lin：2 句", "ou_wang：1 句"]);
});
