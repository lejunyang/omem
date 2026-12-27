import { seqMap } from "../../../../src/core/seq.ts";
import { describe, expect, it, vi } from "vitest";
import { readFileSync, rmSync } from "node:fs";
import ts from "typescript";
import { sqliteTestApp } from "../../../helpers.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, addMember } from "../../../../src/core/users.ts";
import { itemRuns } from "../../../../src/context/items/members/places.ts";
import { upsertItem } from "../../../../src/context/items/store.ts";
import * as queries from "../../../../src/core/db.ts";
import { all, exec, openSqliteFile, openDb, sqliteFunction, run, type SqlParams } from "../../../../src/core/db.ts";

// Read the delivered SQL, so a later source edit must still preserve these fixtures.
function sourceSql(file: string, needle: string): string {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text.includes(needle)) found.push(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source); expect(found, `${file}: ${needle}`).toHaveLength(1); return found[0];
}
const tables = `
 create table runs(id text primary key,status text,kind text,parent_id text,input text,output text);
 create index runs_continue_from on runs(json_extract(input,'$.continueFrom'));
 create index runs_parent on runs(parent_id);
 create table code_tasks(id integer primary key,work_id text,state text,origin text);
 create table ui_pages(id text,version integer,user_id text,primary key(id,version));
 create table lark_kb_reads(space_id text,read integer,at text);
 create table item_events(id integer primary key,item_id text,kind text,at text,run_id text);
 create index item_events_item_at on item_events(item_id,at);
 create table item_stages(item_id text,stage_id text,state text);
 create table item_flows(item_id text,ended_at text,definition text);
 create table page_writes(space_id text,slug text,at text,actor text);
 create table pages(id text primary key,title text,visibility text not null default 'space');
 create table asks(id text,context text);
 create table page_corrections(id text,space_id text,slug text,wrong text,right text,"by" text,at text,pipeline text,updated_at text);
 create table item_materials(id integer primary key,item_id text,kind text,ref text,unique(item_id,kind,ref));
 create table credential_run_grants(root text,requester text,holder text,kind text,resource text,primary key(root,requester,holder,kind,resource));
 create table lark_messages(message_id text,source_id text,line integer,create_ms integer);
 create table lark_message_lines(message_id text,source_id text,line integer);
 create table kv(key text primary key,value text);
`;
interface Case { file: string; needle: string; before: string; seed: string; params: SqlParams; afterParams?: SqlParams; write?: string; unordered?: boolean }
const cases: Case[] = [
 { file: "src/loops/coding/checks/code-check-state.ts", needle: "as evidence from runs", before: "select json_extract(output, '$.repositoryCheckEvidence') as evidence from runs where kind = 'code' and (id = ? or json_extract(input, '$.continueFrom') = ?) and evidence is not null order by rowid desc", seed: `insert into runs(id,kind,input,output) values('r','code','{}','{}'),('next','code','{"continueFrom":"r"}','{"repositoryCheckEvidence":[]}'),('other','ask','{}','{"repositoryCheckEvidence":1}')`, params: ["r", "r"] },
 { file: "src/loops/improve/drift.ts", needle: "86400000 ms", before: "select (julianday(json_extract(origin,'$.finishedAt'))-julianday(json_extract(origin,'$.startedAt')))*86400000 ms from code_tasks where work_id=? and state='done' and id!=? and ms>0 order by ms", seed: `insert into code_tasks values(1,'w','done','{"startedAt":"2026-01-01","finishedAt":"2026-01-02"}'),(2,'w','done','{}'),(3,'w','done','{"startedAt":"2026-01-02","finishedAt":"2026-01-01"}')`, params: ["w", 9] },
 { file: "src/kernel/asks/ui-pages.ts", needle: "select user_id, version", before: "select user_id, max(version) version from ui_pages where id = ?", seed: "insert into ui_pages values('p',2,'u'),('p',1,'u'),('q',9,'v')", params: ["p"] },
 { file: "src/adapters/channels/lark/docs/lark-knowledge.ts", needle: "select space_id, sum(read)", before: "select space_id, sum(read) n from lark_kb_reads where at > ? group by 1 having n > 0 order by n desc", seed: "insert into lark_kb_reads values('a',1,'2026'),('a',1,'2026'),('b',0,'2026'),('c',1,'2025')", params: ["2025"] },
 { file: "src/loops/flows/signals.ts", needle: "json_extract(d.value,'$.done.signal') as signal", before: "select s.item_id,s.stage_id,json_extract(d.value,'$.done.signal') as signal from item_stages s join item_flows f on f.item_id=s.item_id,json_each(f.definition,'$.stages') d where s.state='doing' and f.ended_at is null and json_extract(d.value,'$.id')=s.stage_id and signal is not null order by s.item_id,s.stage_id", seed: `insert into item_flows values('i',null,'{"stages":[{"id":"a","done":{"signal":"ready"}},{"id":"b"}]}'); insert into item_stages values('i','a','doing'),('i','b','doing')`, params: [] },
 { file: "src/loops/insights/learning-digest.ts", needle: "select w.space_id, w.slug", before: "select w.space_id,w.slug,not exists(select 1 from page_writes e where e.space_id=w.space_id and e.slug=w.slug and e.at<?) first,p.title from page_writes w left join pages p on p.id=w.space_id||'/'||w.slug where w.actor='agent' and w.at>=? and w.at<? group by w.space_id,w.slug order by max(w.at) desc", seed: "insert into pages(id,title) values('s/a','Page A'); insert into page_writes values('s','a','2026-01','agent'),('s','a','2026-02','agent'),('s','b','2026-03','agent')", params: ["2026", "2026", "2027"] },
 { file: "src/loops/chat/front-desk.ts", needle: "with recursive tree(id)", before: "with recursive tree(id) as (values(?) union select r.id from tree join runs r on r.parent_id=tree.id union select r.id from tree cross join runs r indexed by runs_continue_from on json_extract(r.input,'$.continueFrom')=+tree.id) select status from tree join runs using(id) where tree.id!=?", seed: `insert into runs(id,status,parent_id,input) values('r','running',null,'{}'),('a','done','r','{}'),('b','failed',null,'{"continueFrom":"r"}'),('c','queued','a','{"continueFrom":"b"}'),('other','done',null,'{}')`, params: ["r", "r"], unordered: true },
 { file: "src/kernel/modules/plugins/services/notifier.ts", needle: "as \"grant\"", before: "select json_extract(context,'$.expiresAt') at,json_extract(context,'$.operationGrant.expiresAt') as 'grant' from asks where id=?", seed: `insert into asks values('a','{"expiresAt":"2026","operationGrant":{"expiresAt":10}}')`, params: ["a"] },
 { file: "src/context/wiki/corrections.ts", needle: "select wrong,", before: "select wrong,right from page_corrections where space_id=? order by at desc,rowid desc limit 20", seed: "insert into page_corrections(id,space_id,wrong,right,at) values('a','s','before','after','2026'),('b','s','old','new','2026')", params: ["s"] },
 { file: "src/context/wiki/corrections.ts", needle: "insert into page_corrections", before: 'insert into page_corrections(id,space_id,slug,wrong,right,"by",at,pipeline,updated_at) values(?,?,?,?,?,?,?,?,?)', seed: "", params: ["a", "s", "p", "before", "after", "u", "2026", null, "2026"], write: "select * from page_corrections" },
 { file: "src/context/sources/links/duplicates.ts", needle: "update item_materials set ref", before: "update or ignore item_materials set ref=? where kind='source' and ref=?", seed: "insert into item_materials values(1,'a','source','old'),(2,'a','source','kept'),(3,'b','source','old'),(4,'b','run','old')", params: ["kept", "old"], afterParams: ["kept", "old", "kept"], write: "select * from item_materials order by id" },
 { file: "src/kernel/agent/credentials/credential-confirm.ts", needle: "insert or replace into credential_run_grants", before: "insert or replace into credential_run_grants select ?,?,?,?,? where exists(select 1 from runs where id=? and status in ('running','queued'))", seed: "insert into runs(id,status) values('r','running'); insert into credential_run_grants values('r','u','h','k','x')", params: ["r", "u", "h", "k", "x", "r"], write: "select rowid,* from credential_run_grants" },
 { file: "src/loops/flows/delivery.ts", needle: "partition by run_id", before: "select distinct run_id from item_events where item_id=? and kind='git-push' and at>? and at<=? order by id desc limit 8", seed: "insert into item_events values(1,'i','git-push','2026-02','a'),(2,'i','git-push','2026-01','b'),(3,'i','git-push','2026-03','a'),(4,'i','git-push','2026-01','c'),(5,'i','other','2026-02','x'),(6,'i','git-push','2026-04',null),(7,'i','git-push','2026-05',null)", params: ["i", "2026", "2027"] },
 { file: "src/adapters/channels/lark/messages/lark-messages.ts", needle: "select m.*, coalesce(l.line", before: "select m.*,coalesce(l.line,case when m.source_id=? then m.line end) line from lark_messages m left join lark_message_lines l on l.message_id=m.message_id and l.source_id=? where (l.source_id is not null or m.source_id=?) and (coalesce(l.line,case when m.source_id=? then m.line end) is null or coalesce(l.line,case when m.source_id=? then m.line end) between ? and ?) order by m.create_ms,line", seed: "insert into lark_messages values('a','old',20,1),('b','s',2,1),('c','s',null,1); insert into lark_message_lines values('a','s',1)", params: ["s", "s", "s", "s", "s", 1, 30] },
 { file: "src/adapters/channels/lark/identity/grants.ts", needle: "delete from kv where key glob 'lark_grant:*'", before: "delete from kv where key glob 'lark_grant:*' and cast(json_extract(value, '$.at') as integer) < ?",
   seed: `insert into kv values('lark_grant:a','{"at":100}'),('lark_grant:b','{"at":900}'),('lark_grant:c','{"at":"50"}'),('other','2026-12-11'),('plain','{"at":1}')`, params: [500], write: "select key from kv order by key" },
];
describe("源 SQL SQLite 回归", () => {
 it.each([0,1])('引用合并的 stale 数字参数显式非零，flag=%s 时改前改后同结果', async flag => {
   const after=sourceSql('src/context/sources/links/duplicates.ts','update source_notes set source_id = ?');
   const before=after.replace('case when ? <> 0 then','case when ? then');
   const rows=await seqMap([before,after], async sql=>{
     const db=openSqliteFile(':memory:');
     try {
       await exec(db,"create table source_notes(id integer primary key,source_id text,line_start integer,line_end integer,quote text,quote_hash text,stale_at text);insert into source_notes values(1,'old',1,2,'old','old','2026-01-01')");
       await run(db,sql,'kept',3,4,'new','new',flag,'2026-01-02',1);
       return await all(db,'select * from source_notes');
     } finally { db.close(); }
   });
   expect(rows[1]).toEqual(rows[0]);
 });
 it('进度候选在分层投影筛选别名，输出和顺序与原 SQLite 相同', async () => {
   const source = readFileSync('src/loops/chat/progress.ts','utf8');
   const start = source.indexOf('`with candidates as (select r.id,r.created_at,');
   const after = source.slice(start + 1, source.indexOf('`, ...work.params, ids)', start)).replace('${work.sql}', '1');
   const before = after.replace('with candidates as (select r.id,r.created_at,', 'select r.id,')
     .replace(')))\n    select id,board,code,review from candidates where board or code or review', ')) and (board or code or review)');
   const db = openSqliteFile(':memory:');
   try {
     await exec(db, "create table runs(id text,kind text,input text,output text,created_at text);create table agent_work_tasks(work_id text);create table code_tasks(work_id text);create table reviews(code_run_id text);insert into runs values('a','code','{}','{}','2026-02'),('b','agent','{}','{}','2026-01'),('c','ask','{}','{}','2026-03');insert into agent_work_tasks values('b')");
     expect(await all(db, after, '["a","b","c"]')).toEqual(await all(db, before, '["a","b","c"]'));
     expect(await all(db, after, '["a","b","c"]')).toHaveLength(2);
   } finally { db.close(); }
 });
 for (const c of cases) it(c.file + " · " + c.needle, async () => {
   const results = await seqMap([c.before, sourceSql(c.file, c.needle)], async (sql, index) => {
     const db = openSqliteFile(":memory:");
     try {
       await exec(db, tables); if (c.seed) await exec(db, c.seed);
       const params = index === 1 ? c.afterParams ?? c.params : c.params;
       if (c.write) { await run(db, sql, ...params); return await all(db, c.write); }
       const rows = await all(db, sql, ...params);
       return c.unordered ? rows.map(r => JSON.stringify(r)).sort() : rows;
     } finally { db.close(); }
   });
   expect(results[1]).toEqual(results[0]);
 });
 it("delivery 超过 8 个 run 时按首次推送代表 id 倒序截断", async () => {
   const db = openSqliteFile(":memory:");
   try {
     await exec(db, tables);
     for (let n = 1; n <= 10; n++) {
       await run(db, "insert into item_events(id,item_id,kind,at,run_id) values(?,?,?,?,?)", n, "i", "git-push", "2026-01-02", `r${n}`);
       await run(db, "insert into item_events(id,item_id,kind,at,run_id) values(?,?,?,?,?)", 21 - n, "i", "git-push", "2026-01-03", `r${n}`);
     }
     const rows = await all<{ run_id: string }>(db, sourceSql("src/loops/flows/delivery.ts", "partition by run_id"), "i", "2026-01-01", "2026-01-04");
     expect(rows.map(row => row.run_id)).toEqual(["r10", "r9", "r8", "r7", "r6", "r5", "r4", "r3"]);
   } finally { db.close(); }
 });
 it("missCandidates 的分组列由 run 唯一决定，SQLite 改前改后同结果", async () => {
   const { knowledgeQuery } = await import("../../../../src/context/wiki/miss-leads.ts");
   const after = sourceSql("src/context/wiki/miss-leads.ts", "recent as materialized");
   const db = openDb(":memory:");
   try {
     expect(["退款流程","1234"].filter(knowledgeQuery)).toEqual(["退款流程"]);
     await run(db, "insert into spaces(id,name,kind,created_at,updated_at) values('a','项目 A','project','2026','2026')");
     await run(db, "insert into runs(id,kind,status,space_id,input,output,created_at) values('r','ask','done','a','{}','{}','2026')");
     for (const [id,query] of [["q1","退款流程"],["q2","1234"]]) await run(db, "insert into search_log(id,run_id,user_id,query,query_hash,at,purpose) values(?,?,?,?,?,?,?)", id,"r","owner",query,id,"2026-01-02","answer");
     const params = { asking:JSON.stringify(["q1"]),recent:"2026-01-01",week:"2025-12-25",month:"2025-12-01",at:"2026-01-03",space:null,limit:60 };
     expect(await all(db, after, params)).toEqual(await all(db, after.replace("group by run_id, space_id, user_id", "group by run_id"), params));
     expect(await all(db, after, params)).toHaveLength(1);
   } finally { db.close(); }
 });
 it("itemRuns 聚合重复 scope，同一运行优先 item，SQLite 改前改后同结果", async () => {
   const app = await sqliteTestApp(), db = app.db;
   const calls = vi.spyOn(queries, "all");
   try {
     await createSpace(app, { id: "team", name: "项目 A" });
     await createUser(app, { id: "lin", name: "小林" });
     await addMember(app, "team", "lin", "editor");
     const item = await upsertItem(app, undefined, { title: "任务 A", spaceId: "team", userId: "owner" });
     for (const [id, scope, at] of [["r", '["team"]', "2026-01-02"], ["private", '["team","personal"]', "2026-01-01"]]) {
       await run(db, "insert into runs(id,kind,status,title,input,output,user_id,space_id,scope,created_at) values(?,'ask','running','任务 A','{}','{}','owner','team',?,?)", id, scope, at);
       await run(db, "insert into run_scope(run_id,kind,key,at) values(?,'item',?,'2026')", id, item.id);
     }
     // Capture the executed SQL and bindings, including the current audience and item-only predicates.
     const also = { member: "lin", ownerId: "owner", spaces: ["team"] };
     for (const audience of [undefined, also]) {
       calls.mockClear();
       const rows = await itemRuns(app, item.id, "owner", false, audience);
       const statements = calls.mock.calls.filter(([, sql]) => sql.includes("from run_scope s join runs r"));
       expect(statements).toHaveLength(1);
       const [, after, ...params] = statements[0];
       const before = after.replace("min(case when s.kind = 'item' then 'item' else 'place' end)", "case when s.kind = 'item' then 'item' else 'place' end");
       expect(before).not.toBe(after);
       expect(await all(db, after, ...params)).toEqual(await all(db, before, ...params));
       expect(rows.map(r => r.id)).toEqual(audience ? ["r"] : ["r", "private"]);
     }
     // The old unaggregated expression could choose either scope on a duplicate.
     await run(db, "insert into item_materials(item_id,kind,ref,created_at) values(?,'conversation','thread','2026')", item.id);
     await run(db, "insert into run_scope(run_id,kind,key,at) values('r','conversation','thread','2026')");
     const rows = await itemRuns(app, item.id, "owner");
     expect(rows.filter(r => r.id === "r").map(r => r.via)).toEqual(["item"]);
   } finally { calls.mockRestore(); db.close(); rmSync(app.home, { recursive: true, force: true }); }
 });

});
