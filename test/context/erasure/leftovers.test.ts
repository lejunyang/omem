import { seqMap } from "../../../src/core/seq.ts";
import { afterEach, describe, expect, it } from "vitest";
import "../../../src/kernel/agent/jobs.ts";
import type { App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember } from "../../../src/core/users.ts";
import { now } from "../../../src/core/util.ts";
import { confirm, goOn, preview, undo } from "../../../src/context/erasure/service.ts";
import { planCopyRead } from "../../../src/context/sources/intake/chat-copies.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { keepCheck } from "../../../src/loops/supervise/script-checks.ts";
import { recordWikiNodes } from "../../../src/adapters/channels/lark/docs/lark-wiki.ts";
import { testApp } from "../../helpers.ts";
import { capture, lin, mei, member, message, wang } from "./fixture.ts";

const apps: App[] = [];
const open = async () => { const app = await testApp(); apps.push(app); return app; };
afterEach(async () => {
  for (const app of apps.splice(0)) { try { await goOn(app); app.db.close(); } catch {} }
  await new Promise<void>((r) => setImmediate(r));
});

describe("删掉以后不留、不漏", () => {
  it("一个群由删掉的那份整理：读过的不重来，还没读的由别人的副本接着读", async () => {
    const app = await open();
    await member(app, "mei", "小梅");
    await member(app, "lin", "小林");
    const messages = [message("oc_team", "c1", "先定登录页", wang), message("oc_team", "c2", "用短信验证码", lin), message("oc_team", "c3", "周四给初稿", mei), message("oc_team", "c4", "初稿发我", wang)];
    for (const user of ["mei", "lin"]) await capture(app, user, "oc_team", messages, "group");
    const [mine, hers] = await seqMap(["personal-mei", "personal-lin"], async (s) => (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_team' and space_id = ?", s))!.id);
    // Mei's copy read the first two and was to read the rest.
    await planCopyRead(app, mine, 1);
    await run(app.db, "update chat_reads set run_id = 'r_read' where message_id in ('om_c1', 'om_c2')");
    await run(app.db, "delete from runs");
    expect((await planCopyRead(app, hers, 1))!.read).toEqual([]);
    await confirm(app, "mei", { scope: { kind: "chat", source: mine }, now: true });
    expect(await planCopyRead(app, hers, 1)).toMatchObject({ read: [3, 4], skipped: [{ from: 1, to: 2, by: "r_read" }] });
    const [r] = await all<{ input: string; space_id: string }>(app.db, "select input, space_id from runs where kind = 'ingest' and status = 'queued'");
    expect(r.space_id).toBe("personal-lin");
    expect(JSON.parse(r.input)).toMatchObject({ sourceIds: [hers], sourceStarts: { [hers]: 3 } });
  });

  it("知识库节点的标题跟着文档删，重新列目录也不带回来；别人也收了的留着", async () => {
    const app = await open(), space = await member(app, "mei", "小梅"), other = await member(app, "lin", "小林");
    const doc = async (spaceId: string, id: string, title: string) => (await upsertSource(app, { spaceId, kind: "doc", uri: `https://tenant.larkoffice.com/wiki/${id}`, title, text: `${title}的正文，写了好几行`, meta: { documentId: id } })).id;
    const gone = await doc(space, "obj1", "调薪方案"), both = await doc(space, "obj2", "值班表");
    await doc(other, "obj2", "值班表");
    const node = (token: string, objToken: string, title: string) => ({ nodeToken: token, spaceId: "kb", title, objToken, objType: "docx", nodeType: "origin", hasChild: false });
    const list = () => recordWikiNodes(app, [node("n1", "obj1", "调薪方案"), node("n2", "obj2", "值班表")] as Parameters<typeof recordWikiNodes>[1]);
    await list();
    await run(app.db, "update wiki_nodes set source_id = ? where token = 'n1'", gone);
    await run(app.db, "update wiki_nodes set source_id = ? where token = 'n2'", both);
    const titles = async () => (await all<{ title: string }>(app.db, "select title from wiki_nodes order by token")).map((n) => n.title);
    const e = await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id: gone }, { id: both }] } });
    expect(await titles()).toEqual(["", "值班表"]);
    await undo(app, "mei", e.id);
    expect(await titles()).toEqual(["调薪方案", "值班表"]);
    await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id: gone }, { id: both }] }, now: true });
    await goOn(app);
    await list();
    expect(await titles()).toEqual(["", "值班表"]);
  });

  it("盯着的脚本查到过这份材料的原文，留下的检查里一起擦掉；别人的不动", async () => {
    const app = await open(), space = await member(app, "mei", "小梅"), text = "调薪方案第一条：试用期满以后按新的档位发放";
    await member(app, "lin", "小林");
    const { id } = await upsertSource(app, { spaceId: space, kind: "note", uri: "note:raise", title: "调薪方案", text });
    for (const userId of ["mei", "lin"]) await keepCheck(app, { userId, script: "文档最近改动", args: {}, version: "v1", at: now(), everyMs: 300_000, ok: true, output: JSON.stringify({ changed: 1, last: text }), judged: "unmet", runId: `r_${userId}` });
    await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id }] }, now: true });
    await goOn(app);
    const left = Object.fromEntries((await all<{ user_id: string; output: string }>(app.db, "select user_id, output from script_checks")).map((r) => [r.user_id, r.output]));
    expect(left.mei).not.toContain("试用期满");
    expect(JSON.parse(left.mei).changed).toBe(1);
    expect(left.lin).toContain(text);
  });

  it("会话里的附件后来归到别的空间，删会话时也在清单里；别人放进去的不算", async () => {
    const app = await open(), space = await member(app, "mei", "小梅");
    await member(app, "lin", "小林");
    await createSpace(app, { id: "proj", name: "项目 A" });
    for (const id of ["mei", "lin"]) await addMember(app, "proj", id, "editor");
    await capture(app, "mei", "oc_wang", [message("oc_wang", "f1", "名单在这", wang)]);
    const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_wang'"))!.id;
    const file = async (spaceId: string, uri: string, by: string) => (await upsertSource(app, { spaceId, kind: "doc", uri, title: uri.split("/").at(-1)!, text: `${uri}：小王、小林`, meta: { capturedBy: by } })).id;
    const here = await file(space, "lark:oc_wang/om_f1/k1/名单.txt", "mei"), filed = await file("proj", "lark:oc_wang/om_f1/k2/排班.txt", "mei"), hers = await file("proj", "lark:oc_wang/om_f1/k3/别的.txt", "lin");
    await run(app.db, "update sources set updated_at = ? where id = ?", now(), hers);
    expect((await preview(app, "mei", { kind: "chat", source: chat })).targets.map((t) => t.id).sort()).toEqual([chat, here, filed].sort());
  });
});
