import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { all, one, openDb, run } from "../../../src/core/db.ts";

it("第 306 版：本人对单个会话的采集方式和各人排除的文档搬进同一张表，原来的地方清掉，别的设置不动", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-v306-"));
  try {
    const old = openDb(join(dir, "omem.db"), { through: 305 });
    const at = "2026-12-01T00:00:00.000Z";
    const exclude = [{ kind: "wiki", token: "PlanA", url: "https://tenant.larkoffice.com/wiki/PlanA", title: "项目 A 方案" }, { kind: "folder", token: "Priv", url: "https://tenant.larkoffice.com/drive/folder/Priv" },
      // 坏的旧数据不能让升级停下：重复的一条、没有编号的一条、没有链接的一条。
      { kind: "wiki", token: "PlanA", url: "https://tenant.larkoffice.com/wiki/PlanA" }, { kind: "doc", url: "https://tenant.larkoffice.com/docx/Lost" }, { kind: "doc", token: "NoLink" }];
    await run(old, "insert into users(id,name,role,status,created_at,settings) values('owner','本人','owner','active',?,'{}'),('ann','小安','member','active',?,?) on conflict do nothing", at, at, JSON.stringify({ larkDocs: { exclude, teamHoming: false }, larkCapture: { group: true } }));
    await run(old, "insert into chat_settings(channel,chat_id,settings) values('lark-capture','oc_a','{\"policy\":\"skip\"}'),('lark-capture','oc_b','{}'),('lark','oc_a','{\"spaceId\":\"personal\"}')");
    old.close();
    const db = openDb(join(dir, "omem.db"));
    try {
      expect(await all(db, "select user_id, channel, target_kind, target, name, url, collect, scope from capture_settings order by user_id, target")).toEqual([
        { user_id: "ann", channel: "lark", target_kind: "doc", target: "NoLink", name: "", url: "", collect: "skip", scope: null },
        { user_id: "ann", channel: "lark", target_kind: "wiki", target: "PlanA", name: "项目 A 方案", url: "https://tenant.larkoffice.com/wiki/PlanA", collect: "skip", scope: null },
        { user_id: "ann", channel: "lark", target_kind: "folder", target: "Priv", name: "", url: "https://tenant.larkoffice.com/drive/folder/Priv", collect: "skip", scope: null },
        { user_id: "owner", channel: "lark", target_kind: "chat", target: "oc_a", name: "", url: "", collect: "skip", scope: null },
      ]);
      expect(await all(db, "select channel, chat_id from chat_settings")).toEqual([{ channel: "lark", chat_id: "oc_a" }]);
      expect(JSON.parse((await one<{ settings: string }>(db, "select settings from users where id = 'ann'"))!.settings)).toEqual({ larkDocs: { teamHoming: false }, larkCapture: { group: true } });
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
