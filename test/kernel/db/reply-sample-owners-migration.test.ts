import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { all, openDb, run } from "../../../src/core/db.ts";

it("第 319 版：老的回复样本归关注或事项的主人，其余归本人", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-reply-samples-")), file = join(dir, "omem.db"), at = "2026-12-01T00:00:00.000Z";
  try {
    let db = openDb(file, { through: 318 });
    try {
      await run(db, "insert into listen_contexts(id,kind,name,created_at,updated_at,user_id) values('c1','place','项目 A',?,?,'lin')", at, at);
      await run(db, "insert into items(id,space_id,kind,title,created_at,updated_at,user_id) values('i1','shop','todo','核对退款',?,?,'zhao')", at, at);
      const add = (id: string, context: string | null, source: string, final: string | null) =>
        run(db, "insert into reply_samples(id,channel,chat_id,chat_kind,ask,last_ms,created_at,context_id,source,final) values(?,'lark','oc_a','group','退款？',1,?,?,?,?)", id, at, context, source, final);
      await add("a", "c1", "listen", null);
      await add("b", null, "item", "i1");
      await add("c", null, "mention", "按行算");
    } finally { db.close(); }
    db = openDb(file);
    try {
      expect(await all(db, "select id, user_id from reply_samples order by id")).toEqual([{ id: "a", user_id: "lin" }, { id: "b", user_id: "zhao" }, { id: "c", user_id: "owner" }]);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
