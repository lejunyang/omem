import { seqEach } from "../../../src/core/seq.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { all, openDb, run } from "../../../src/core/db.ts";

it("starts from the searches already kept, with what each turn cited and opened", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-uses-"));
  try {
    const old = openDb(join(dir, "omem.db"), { through: 321 });
    const at = (n: number) => `2026-12-0${n}T08:00:00.000Z`;
    const turn = async (id: string, kind: string, input: object, searches: { q: string; at: string; opened?: string[] }[], cites: string[] = []) => {
      await run(old, "insert into runs(id, kind, status, input, created_at) values(?,?,'done',?,?)", id, kind, JSON.stringify(input), at(1));
      await seqEach(searches, (s, i) => run(old, "insert into search_log(id, at, run_id, user_id, purpose, query, query_hash, opened) values(?,?,?,?,'answer',?,?,?)", `${id}-${i}`, s.at, id, "owner", s.q, s.q, JSON.stringify(s.opened ?? [])));
      if (!cites.length) return;
      await run(old, "insert or ignore into conversations(id, space_id, title, created_at, updated_at) values('c1','personal','查问题',?,?)", at(1), at(1));
      await run(old, "insert into messages(id, conversation_id, role, text, run_id, created_at) values(?,'c1','assistant','答',?,?)", `m-${id}`, id, at(1));
      for (const c of cites) await run(old, "insert into source_cites(source_id, ref, kind, at) values(?,?,'answer',?)", c, `msg:m-${id}`, at(1));
    };
    await turn("both", "ask", { conversationId: "c1" }, [{ q: "网关证书", at: at(1), opened: ["src:doc", "page:personal/gateway"] }, { q: "证书续期", at: at(2) }, { q: "网关证书", at: at(3) }], ["cert", "doc"]);
    await turn("opened", "agent", {}, [{ q: "域名解析", at: at(1), opened: ["src:dns"] }]);
    await turn("nothing", "ask", {}, [{ q: "没用上", at: at(1), opened: ["page:personal/gateway"] }]);
    await turn("guest", "guest", {}, [{ q: "外面的人问的", at: at(1), opened: ["src:dns"] }]);
    await turn("many", "ask", {}, Array.from({ length: 9 }, (_, i) => ({ q: `第 ${i} 次`, at: at(i + 1), opened: ["src:dns"] })));
    old.close();

    const db = openDb(join(dir, "omem.db"));
    try {
      const rows = await all<{ run_id: string; conversation_id: string | null; at: string; text: string; cited: string; opened: string }>(db, "select run_id, conversation_id, at, text, cited, opened from search_uses order by run_id, at");
      const of = (id: string) => rows.filter((r) => r.run_id === id).map((r) => ({ ...r, cited: (JSON.parse(r.cited) as string[]).sort(), opened: JSON.parse(r.opened) as string[] }));
      expect(of("both")).toEqual([
        { run_id: "both", conversation_id: "c1", at: at(1), text: "网关证书", cited: ["cert", "doc"], opened: ["doc"] },
        { run_id: "both", conversation_id: "c1", at: at(2), text: "证书续期", cited: ["cert", "doc"], opened: ["doc"] },
      ]);
      expect(of("opened")).toEqual([{ run_id: "opened", conversation_id: null, at: at(1), text: "域名解析", cited: [], opened: ["dns"] }]);
      expect([of("nothing"), of("guest")]).toEqual([[], []]);
      expect(of("many").map((r) => r.text)).toEqual(Array.from({ length: 6 }, (_, i) => `第 ${i} 次`));
    } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("tells where they came from, and takes in what rules and flows used before", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omem-uses-origin-"));
  try {
    const old = openDb(join(dir, "omem.db"), { through: 326 });
    const at = "2026-12-01T08:00:00.000Z";
    const work = async (id: string, kind: string, input: object, opened: string[], status = "done") => {
      await run(old, "insert into runs(id, kind, status, input, created_at) values(?,?,?,?,?)", id, kind, status, JSON.stringify(input), at);
      await seqEach(opened, (source, seq) => run(old, "insert into run_events(run_id, seq, at, type, data) values(?,?,?,'source-read',?)", id, seq, at, JSON.stringify({ source, from: 1, to: 9 })));
    };
    const rule = { id: "r1", name: "值班" };
    await work("fired", "agent", { task: "# 规则触发", rule, triggers: [{ publicSummary: "网关连不上", summary: "群「值班」；网关连不上" }] }, ["cert", "dns", "cert"]);
    await work("event", "agent", { task: "# 规则触发", rule, triggers: [{ summary: "文档有更新" }] }, ["dns"]);
    await work("stage", "flow-stage", { task: "写方案".repeat(300), itemId: "i1" }, ["plan"]);
    await work("opened-nothing", "agent", { task: "# 规则触发", rule }, []);
    await work("failed", "agent", { task: "# 规则触发", rule }, ["dns"], "failed");
    await work("handed-over", "agent", { task: "查一下" }, ["dns"]);
    await run(old, "insert into search_uses(run_id, user_id, at, text, cited) values('asked','owner',?,'网关证书','[\"cert\"]')", at);
    old.close();
    const db = openDb(join(dir, "omem.db"));
    try {
      const rows = await all<{ run_id: string; origin: string | null; user_id: string; text: string; cited: string; opened: string }>(db, "select run_id, origin, user_id, text, cited, opened from search_uses order by run_id");
      expect(rows.map((r) => ({ ...r, opened: (JSON.parse(r.opened) as string[]).sort() }))).toEqual([
        { run_id: "asked", origin: null, user_id: "owner", text: "网关证书", cited: '["cert"]', opened: [] },
        { run_id: "event", origin: "rule:r1", user_id: "owner", text: "文档有更新", cited: "[]", opened: ["dns"] },
        { run_id: "fired", origin: "rule:r1", user_id: "owner", text: "网关连不上", cited: "[]", opened: ["cert", "dns"] },
        { run_id: "stage", origin: "item:i1", user_id: "owner", text: "写方案".repeat(300).slice(0, 500), cited: "[]", opened: ["plan"] },
      ]);
    } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
