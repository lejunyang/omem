import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { all, openDb, run } from "../../../src/core/db.ts";

it("第 301 版：成员采集时标成本人的消息改回普通发言，本人和认不出的不动", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-owner-messages-")), file = join(dir, "omem.db"), at = "2026-12-01T00:00:00.000Z";
  try {
    let db = openDb(file, { through: 300 });
    try {
      await run(db, "insert or ignore into users(id,name,role,created_at) values('owner','本人','owner',?)", at);
      await run(db, "insert into users(id,name,created_at) values('lin','小林',?)", at);
      for (const [id, user] of [["ou_lin_bot", "lin"], ["ou_me_bot", "owner"]])
        await run(db, "insert into identities(channel,external_id,user_id,kind,created_at) values('lark',?,?,'alias',?)", id, user, at);
      for (const [name, cli, bot] of [["小林", "ou_lin_cli", "ou_lin_bot"], ["本人", "ou_me_cli", "ou_me_bot"]])
        await run(db, "insert into lark_people(name,cli_open_id,bot_open_id,updated_at) values(?,?,?,?)", name, cli, bot, at);
      for (const [sender, kind] of [["ou_lin_bot", "owner"], ["ou_lin_cli", "owner"], ["ou_me_bot", "owner"], ["ou_me_cli", "owner"], ["ou_unknown", "owner"], ["cli_app", "app"]])
        await run(db, "insert into lark_messages(message_id,chat_id,sender_id,sender_kind,create_ms) values(?,'oc_a',?,?,1)", `om_${sender}`, sender, kind);
      await run(db, "insert into lark_messages(message_id,chat_id,sender_kind,create_ms) values('om_none','oc_a','owner',1)");
    } finally { db.close(); }
    db = openDb(file);
    try {
      expect(await all(db, "select message_id id from lark_messages where sender_kind='user' order by id")).toEqual([{ id: "om_ou_lin_bot" }, { id: "om_ou_lin_cli" }]);
      expect((await all(db, "select message_id id from lark_messages where sender_kind='owner' order by id")).map(m => m.id)).toEqual(["om_none", "om_ou_me_bot", "om_ou_me_cli", "om_ou_unknown"]);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
