import { seqMap } from "../../../../src/core/seq.ts";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { App } from "../../../../src/core/app.ts";
import { all, one, openSqliteFile, run, setKv, sqliteExec } from "../../../../src/core/db.ts";
import { createSpace, relateSpaces } from "../../../../src/core/spaces.ts";
import { now } from "../../../../src/core/util.ts";
import { confirm, goOn, undo } from "../../../../src/context/erasure/service.ts";
import { remember, supersede } from "../../../../src/context/memory/store.ts";
import { search } from "../../../../src/context/search/search.ts";
import { bindSourceAddress } from "../../../../src/context/shared/addresses/source.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { defaultUser, freezeWorld } from "../../../../src/loops/improve/worlds/freeze.ts";
import { restoreWorld } from "../../../../src/loops/improve/worlds/restore.ts";
import { blobsDir, dropWorld, listWorlds, readRows, worldText } from "../../../../src/loops/improve/worlds/store.ts";
import { capture, member, mei, message, wang } from "../../../context/erasure/fixture.ts";
import { sqliteOnly, sqliteTestApp } from "../../../helpers.ts";

const SECRET = "fake-secret-7f3a91";
const clean = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
/** Every file under a directory, as it reads once unpacked. */
function* filesUnder(dir: string): Generator<[string, string]> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    if (e.isDirectory()) yield* filesUnder(path);
    else yield [path, (e.name.endsWith(".zst") ? zstdDecompressSync(readFileSync(path)) : readFileSync(path)).toString("latin1")];
  }
}
const holding = (dir: string, word: string) => [...filesUnder(dir)].filter(([, text]) => text.includes(Buffer.from(word).toString("latin1"))).map(([path]) => path);
/** Rows of an assembled world, without opening it as a library (that settles this process's modules). */
async function rowsOf<T>(home: string, sql: string): Promise<T[]> {
  const db = openSqliteFile(join(home, "omem.db"), { readOnly: true });
  try { return await all<T>(db, sql); } finally { db.close(); }
}

describe.skipIf(sqliteOnly("冻结只从 SQLite 的数据目录来"))("冻结库的导出和重建", async () => {
  const app = await sqliteTestApp(), tmp = mkdtempSync(join(tmpdir(), "omem-worlds-")), evals = join(tmp, "evals");
  let n = 0;
  const fresh = () => join(tmp, `home${++n}`);
  afterAll(() => { app.db.close(); clean(app.home); clean(tmp); });

  await createSpace(app, { id: "proj", name: "项目 A" });
  await createSpace(app, { id: "other", name: "项目 B" });
  await relateSpaces(app, "proj", "personal", { origin: "owner" });
  const mine = await member(app, "mei", "小梅");
  await relateSpaces(app, "proj", mine, { origin: "owner" });
  const doc = async (spaceId: string, uri: string, title: string, text: string, kind: "doc" | "work" = "doc", meta: Record<string, unknown> = {}) => (await upsertSource(app, { spaceId, kind, uri, title, text, meta })).id;
  const guide = await doc("proj", "guide", "差旅报销指南", "# 差旅报销指南\n\n住宿每晚上限五百元，超出要写明原因。\n\n交通按实际票据报销。");
  const flow = await doc("proj", "flow", "报销流程", "# 报销流程\n\n先提交单据，再由主管确认，最后财务打款。\n\n打款一般要五个工作日。");
  for (let i = 0; i < 12; i++) await doc("proj", `note-${i}`, `会议记录 ${i}`, `第 ${i} 次会议：讨论了报销上限和第 ${i} 项预算，决定${i % 2 ? "提高" : "保持"}住宿标准。`);
  const work = await doc("proj", "work/报告/总结", "上一轮总结", "上一轮写页面时的总结：住宿上限五百元。", "work");
  const cited = await doc("other", "terms", "名词表", "项目 B 的名词表：单据指发票和行程单。");
  await doc("other", "unrelated", "无关材料", "项目 B 自己的安排，没有谁引用。");
  const own = await doc("personal", "todo", "我的备忘", "本人的备忘：周五之前交单据。");
  const secretOfHers = await doc(mine, "diary", "小梅的笔记", "小梅自己的笔记，只有她能看。");
  const quiet = await doc("proj", "quiet", "只给自己看的", "这一份设成了仅私下，别人不该看到。");
  await run(app.db, "update sources set visibility = 'private' where id = ?", quiet);
  // 按曾用名冻结，不能从现在的材料标题重新猜。只取有权访问、范围内的原件。
  for (const [id, space, title] of [[guide, "proj", "标准"], [flow, "proj", "审批"], [quiet, "proj", "草稿"], [cited, "other", "名词"]])
    await bindSourceAddress(app, { space, kind: "sources", path: "文档/旧" + title + ".md" }, id);
  const first = await remember(app, { spaceId: "proj", kind: "fact", subject: "住宿上限", content: "差旅住宿每晚上限三百元", sourceRefs: [`src:${guide}`] });
  const second = await supersede(app, first.id, { content: "差旅住宿每晚上限五百元", sourceRefs: [`src:${guide}#L3`] });
  const hers = await remember(app, { spaceId: mine, kind: "preference", content: "小梅喜欢早上开会" });
  await writePage(app, "proj", "报销/住宿", { meta: { title: "住宿标准", summary: "差旅住宿怎么报" }, body: `每晚上限五百元[1](src:${guide}#L3)。单据的意思见[名词表](src:${cited}#L1)，流程见 [[报销/流程]]。` });
  await writePage(app, "proj", "报销/流程", { meta: { title: "报销流程" }, body: `先提交，再确认，最后打款[1](src:${flow}#L3)。` });
  await run(app.db, "update pages set created_at = '2026-11-01T00:00:00.000Z', updated_at = '2026-11-20T00:00:00.000Z' where slug = '报销/住宿'");
  await run(app.db, "update page_cites set hash = 'old' where page_id = 'proj/报销/流程'");
  await run(app.db, "insert into page_aliases(space_id, alias, slug) values('proj', '住宿', '报销/住宿')");
  mkdirSync(join(app.libraryDir, "proj", "sections"), { recursive: true });
  writeFileSync(join(app.libraryDir, "proj", "sections", "rules.md"), "---\nname: 规则\nkind: page\n---\n\n写报销的规则。\n");
  const nominate = (id: string, space: string, refs: string[]) => run(app.db, "insert into distill_nominations(id, kind, conclusion, space_id, refs, run_id, created_at, updated_at) values(?, 'knowledge', '打款要五个工作日', ?, ?, 'r1', ?, ?)", id, space, JSON.stringify(refs), now(), now());
  await run(app.db, "insert into runs(id, kind, space_id, status, title, input, user_id, created_at) values('r1', 'outcome-review', 'proj', 'done', '回看', '{}', 'owner', ?), ('r2', 'agent', 'personal', 'done', '小梅的提问', '{}', 'mei', ?)", now(), now());
  await run(app.db, "insert into run_events(run_id, seq, at, type, data) values('r1', 1, ?, 'text', '{\"text\":\"打款要多久\"}'), ('r2', 1, ?, 'text', '{\"text\":\"小梅问的话\"}')", now(), now());
  await nominate("dn1", "proj", [`src:${flow}#L5`, "run:r1", "run:r2"]);
  await nominate("dn2", "other", []);
  await run(app.db, "insert into wiki_questions(id, space_id, page, question, source, status, created_at, updated_at) values('wq1', 'proj', '报销/住宿', '超出的谁来批', 'write', 'open', ?, ?)", now(), now());
  await setKv(app.db, `ingest_to:${guide}`, "5");
  await setKv(app.db, "ingest_to:elsewhere", "9");
  await setKv(app.db, `cloud_key:${guide}`, SECRET);
  // A key wherever one may be: settings, an account, a space, a file beside the pages, a skill's own settings.
  writeFileSync(join(app.home, "config.json"), JSON.stringify({
    token: SECRET, timezone: "Asia/Shanghai", memory: { maxChars: 320, compare: [{ profile: SECRET }] }, wiki: { [SECRET]: SECRET },
    embeddings: { provider: "api", url: `https://user:${SECRET}@example.com/v1`, model: "bge", keyRef: SECRET }, telegram: { token: SECRET }, node: { id: SECRET },
    agents: { default: "claude", profiles: [{ id: "x", command: "x", transport: "acp", env: { KEY: SECRET } }] },
  }));
  await run(app.db, "update users set settings = ?, email = 'a@example.com' where id = 'owner'", JSON.stringify({ answers: { extra: "说简单点" }, memberAi: { key: SECRET } }));
  await run(app.db, "update spaces set settings = ?, root_path = ? where id = 'proj'", JSON.stringify({ autoLint: false, sites: [{ password: SECRET }] }), join(tmp, SECRET));
  writeFileSync(join(app.libraryDir, "proj", ".login.json"), SECRET);
  mkdirSync(join(app.libraryDir, "_skills", "做法"), { recursive: true });
  writeFileSync(join(app.libraryDir, "_skills", "做法", "SKILL.md"), "# 做法\n");
  writeFileSync(join(app.libraryDir, "_skills", "做法", "icon.png"), Buffer.from([0x89, 0x50, 0, 0xff, 0xfe]));
  writeFileSync(join(app.libraryDir, "_skills", "做法", ".env"), SECRET);
  const scope = { name: "项目 A", spaces: ["proj"], user: "owner" };

  it("一来一回：材料、版本链、页面、提名都在，同样的词搜到同样的前 10 名", async () => {
    expect(await defaultUser(app.home)).toBe("owner");
    const w = await freezeWorld({ home: app.home }, evals, scope), into = fresh();
    expect(listWorlds(evals).map((x) => x.id)).toEqual([w.id]);
    expect(w.spaces.map((s) => [s.id, s.why])).toEqual([["proj", "asked"], ["personal", "related"], ["other", "cited"]]);
    expect(w.tables.memories.rows).toBe(2);
    const queries = ["报销", "住宿上限", "打款 工作日", "会议 预算", "名词表", "住宿标准"];
    const top = async (a: App) => {
      const out: string[][] = [];
      for (const q of queries) out.push((await search(a, q, { userId: "owner", spaces: ["proj", "personal"], limit: 10 })).map((h) => `${h.type}:${h.spaceId}:${h.path}`));
      return out;
    };
    const before = await top(app);
    expect(before.every((hits) => hits.length)).toBe(true);

    await restoreWorld(evals, w.id, into);
    const same = async (sql: string) => expect(await rowsOf(into, sql)).toEqual(await all(app.db, sql));
    await same("select id, space_id, uri, title, hash, text, updated_at from sources where visibility <> 'private' and space_id in ('proj', 'personal') order by id");
    await same("select id, content, status, supersedes, superseded_by, valid_to, source_refs from memories where space_id = 'proj' order by id");
    await same("select id, title, summary, body, hash, created_at, updated_at from pages order by id");
    await same("select page_id, source_id, line_start, line_end, hash from page_cites order by page_id, source_id");
    await same("select holder, source_id, line_start, quote, state, created_at from cite_anchors order by holder, source_id");
    await same("select from_id, to_id from page_links order by from_id");
    await same("select alias, slug from page_aliases");
    await same("select address_key, space_id, source_ref from source_addresses where source_ref in (select id from sources where visibility <> 'private') order by address_key");
    expect(await rowsOf(into, "select source_ref from source_addresses where source_ref not in (select id from sources)")).toEqual([]);
    await same("select id, conclusion, refs, status from distill_nominations where space_id = 'proj'");
    await same("select id, question from wiki_questions");
    await same("select source_id, count(*) n, max(line_end) e from chunks where space_id in ('proj', 'personal') and source_id not in (select id from sources where visibility = 'private') group by 1 order by 1");
    expect(await rowsOf(into, "select id from sources where space_id = 'other'")).toEqual([{ id: cited }]);
    expect(await rowsOf(into, "select key from kv where key like 'ingest%'")).toEqual([{ key: `ingest_to:${guide}` }]);
    expect(await rowsOf(into, "select id from schedules where enabled = 1")).toEqual([]);
    expect(await rowsOf(into, "select count(*) n from schedules")).not.toEqual([{ n: 0 }]);
    expect(readFileSync(join(into, "library", "_skills", "做法", "icon.png"))).toEqual(Buffer.from([0x89, 0x50, 0, 0xff, 0xfe]));
    expect(readFileSync(join(into, "library", "proj", "sections", "rules.md"), "utf8")).toContain("写报销的规则");
    const config = JSON.parse(readFileSync(join(into, "config.json"), "utf8"));
    expect(config).toMatchObject({ timezone: "Asia/Shanghai", modules: { disabled: ["lark", "telegram", "onebot"] }, node: {}, backups: [], memory: { maxChars: 320 }, embeddings: { provider: "none", model: "bge" }, agents: { default: "claude" } });
    const back = await App.open(into);
    try { expect(await top(back)).toEqual(before); } finally { back.db.close(); }
    await expect(restoreWorld(evals, w.id, into)).rejects.toThrow("已经有东西");
  }, 120_000);

  it("别人的个人空间、没写明能看的运行不进；密钥在整个输出里找不到", async () => {
    const w = listWorlds(evals)[0], ids = (t: string) => readRows<{ id: string }>(evals, w.id, t).map((r) => r.id);
    expect(ids("sources")).toContain(own);
    expect(ids("sources")).not.toContain(secretOfHers);
    // 仅私下 in a space that is not one's own is nobody's to freeze, the owner's included.
    expect(ids("sources")).not.toContain(quiet);
    expect(ids("memories")).not.toContain(hers.id);
    expect(ids("runs")).toEqual(["r1"]);
    expect(readRows<{ run_id: string }>(evals, w.id, "run_events").map((r) => r.run_id)).toEqual(["r1"]);
    expect(holding(evals, "小梅自己的笔记")).toEqual([]);
    expect(holding(evals, "小梅问的话")).toEqual([]);
    expect(holding(evals, SECRET)).toEqual([]);
    expect(holding(evals, "a@example.com")).toEqual([]);
    // The look itself finds what is there.
    expect(holding(evals, "住宿每晚上限五百元").length).toBeGreaterThan(0);
    expect(readRows<{ id: string; settings: string }>(evals, w.id, "users").find((u) => u.id === "owner")!.settings).toBe(JSON.stringify({ answers: { extra: "说简单点" } }));
  });

  it("按她的身份冻结看不到本人的个人空间，读不到的空间直接拒绝", async () => {
    await expect(freezeWorld({ home: app.home }, evals, { ...scope, user: "mei" })).rejects.toThrow("proj");
    await run(app.db, "insert into space_members(space_id, user_id, role) values('proj', 'mei', 'editor')");
    const w = await freezeWorld({ home: app.home }, evals, { ...scope, user: "mei" });
    expect(w.spaces.map((s) => s.id)).toEqual(["proj", mine]);
    expect(readRows<{ id: string }>(evals, w.id, "sources").map((r) => r.id)).toContain(secretOfHers);
    expect(readRows<{ id: string }>(evals, w.id, "sources").map((r) => r.id)).not.toContain(own);
    await expect(freezeWorld({ home: app.home }, evals, { ...scope, spaces: ["personal"], user: "mei" })).rejects.toThrow("personal");
    expect(existsSync(join(evals, "worlds")) && readdirSync(join(evals, "worlds")).filter((d) => d.endsWith(".part"))).toEqual([]);
    const only = blobsDir(evals), had = holding(only, "小梅自己的笔记");
    expect(had).toHaveLength(1);
    dropWorld(evals, w.id);
    // What the other world has too stays.
    expect(holding(only, "小梅自己的笔记")).toEqual([]);
    expect(holding(only, "住宿每晚上限五百元").length).toBeGreaterThan(0);
  }, 60_000);

  it("运行在哪都会被告知的一起带上：本人的偏好、角色学到的经验、技能的分组和停用；别人的偏好和普通记忆不带", async () => {
    const add = async (spaceId: string, kind: "preference" | "experience" | "fact", content: string, more: { agent?: string; userId?: string } = {}) => (await remember(app, { spaceId, kind, content, ...more })).id;
    const style = await add("personal", "preference", "写文档时先给做法"), learnt = await add("proj", "experience", "写流程页要先核对谁来批", { agent: "wiki-writer" });
    const others = [await add("proj", "experience", "项目 A 的报销单周五之前交"), await add("personal", "fact", "本人在写差旅制度")];
    for (const id of [learnt, others[0]]) await run(app.db, "insert into memory_recalls(memory_id, run_id, at, purpose, via) values(?, 'r1', ?, 'task', 'lesson')", id, now());
    const groups = JSON.stringify({ groups: { 旧的: { enabled: false } }, skills: { 做法: { group: "旧的" } } });
    writeFileSync(join(app.libraryDir, "skill-groups.json"), groups);
    const ids = (id: string) => readRows<{ id: string }>(evals, id, "memories").map((r) => r.id).sort();
    // 项目 B 和个人空间、项目 A 都没有关联；切一块时也带。
    const w = await freezeWorld({ home: app.home }, evals, { ...scope, spaces: ["other"] }), part = await freezeWorld({ home: app.home }, evals, { ...scope, sources: [flow] });
    expect(ids(w.id)).toEqual([style, learnt].sort());
    expect(ids(part.id)).toEqual(expect.arrayContaining([style, learnt]));
    expect(w.spaces.find((s) => s.id === "personal")?.why).toBe("cited");
    expect(readRows(evals, w.id, "sources").some((r) => r.id === own)).toBe(false);
    const home = fresh(), bare = fresh();
    await Promise.all([restoreWorld(evals, w.id, home), restoreWorld(evals, part.id, bare, { without: ["memories"] })]);
    expect(readFileSync(join(home, "library", "skill-groups.json"), "utf8")).toBe(groups);
    // 不带记忆时，写法要求照旧：带过几次也留着，哪条算闲置才和原来一样。
    expect((await rowsOf<{ id: string }>(bare, "select id from memories")).map((r) => r.id).sort()).toEqual([style, learnt].sort());
    expect(await rowsOf(bare, "select memory_id from memory_recalls")).toEqual([{ memory_id: learnt }]);
    for (const id of [w.id, part.id]) dropWorld(evals, id);
    rmSync(join(app.libraryDir, "skill-groups.json"));
    await run(app.db, "delete from memory_recalls");
    await run(app.db, "delete from memories where id in (select value from json_each(?))", JSON.stringify([style, learnt, ...others]));
  }, 120_000);

  it("切一块：只要这份材料和它引到的，靠不上它们的页面、记忆和提名不带", async () => {
    const root = await doc("proj", "index", "目录", `先看 src:${flow}，再看别的。`);
    const w = await freezeWorld({ home: app.home }, evals, { ...scope, sources: [root] });
    expect(readRows<{ id: string }>(evals, w.id, "sources").map((r) => r.id).sort()).toEqual([root, flow].sort());
    expect(readRows<{ id: string }>(evals, w.id, "pages").map((r) => r.id)).toEqual(["proj/报销/流程"]);
    expect([...new Set(readRows<{ source_ref: string }>(evals, w.id, "source_addresses").map(r => r.source_ref))]).toEqual([flow]);
    expect(readRows(evals, w.id, "memories")).toEqual([]);
    expect(readRows<{ id: string }>(evals, w.id, "distill_nominations").map((r) => r.id)).toEqual(["dn1"]);
    await expect(freezeWorld({ home: app.home }, evals, { ...scope, sources: ["nope"] })).rejects.toThrow("nope");
    dropWorld(evals, w.id);
  }, 60_000);

  it("去掉页面、对话记录、记忆再重建", async () => {
    const w = listWorlds(evals)[0], a = fresh(), b = fresh();
    await Promise.all([restoreWorld(evals, w.id, a, { without: ["pages"] }), restoreWorld(evals, w.id, b, { without: ["memories", "conversations"] })]);
    const n = async (home: string, table: string) => (await rowsOf<{ n: number }>(home, `select count(*) n from ${table}`))[0].n;
    expect(await seqMap(["pages", "page_cites", "page_aliases", "distill_nominations", "wiki_questions"], (t) => n(a, t))).toEqual([0, 0, 0, 0, 0]);
    expect(await rowsOf(a, "select 1 from cite_anchors where holder like 'page:%'")).toEqual([]);
    expect([existsSync(join(a, "library", "proj", "wiki")), existsSync(join(a, "library", "proj", "sections"))]).toEqual([false, false]);
    expect([await n(a, "memories"), await n(b, "memories"), await n(b, "pages"), await n(b, "runs")]).toEqual([2, 0, 2, 0]);
    expect(await rowsOf(a, `select id from sources where id = '${work}'`)).toHaveLength(1);
    expect(await rowsOf(b, `select id from sources where id = '${work}'`)).toEqual([]);
  }, 120_000);

  it("来源是旧版本的库：少一列、少一张表也能导，重建出来用默认值", async () => {
    const old = fresh();
    mkdirSync(old);
    const from = openSqliteFile(join(app.home, "omem.db"));
    await sqliteExec(from, `vacuum into '${join(old, "omem.db").replaceAll("'", "''")}'`);
    from.close();
    cpSync(app.libraryDir, join(old, "library"), { recursive: true });
    const db = openSqliteFile(join(old, "omem.db"));
    await sqliteExec(db, "alter table sources drop column reading_store_hint; alter table source_findings drop column topic; drop table wiki_questions; drop table page_corrections; pragma user_version = 310");
    db.close();
    const w = await freezeWorld({ home: old }, evals, { ...scope, name: "旧库" }), into = fresh();
    expect(w.schema).toBe(310);
    expect(w.absent).toEqual(["page_corrections", "wiki_questions"]);
    await restoreWorld(evals, w.id, into);
    expect(await rowsOf(into, `select title, reading_store_hint hint from sources where id = '${guide}'`)).toEqual([{ title: "差旅报销指南", hint: null }]);
    expect(await rowsOf(into, "select count(*) n from pages")).toEqual([{ n: 2 }]);
    // Read, not migrated.
    const after = openSqliteFile(join(old, "omem.db"), { readOnly: true });
    expect(await one(after, "pragma user_version")).toEqual({ user_version: 310 });
    after.close();
    dropWorld(evals, w.id);
  }, 120_000);

  it("彻底删除后正文不在冻结库里，重建时当作没有这份材料；撤回后都回来", async () => {
    const own = join(app.home, "evals"), gone = "暗号是青石板七号，周五之前别告诉别人";
    const letter = await doc(mine, "letter", "一封信", `${gone}。`), short = await doc(mine, "short", "短的", "从七号门进");
    await remember(app, { spaceId: mine, kind: "fact", content: `${gone}（信里说的）`, sourceRefs: [`src:${letter}`] });
    await capture(app, "mei", "oc_wang", [message("oc_wang", "m1", "这次的口令改成了乌木长颈鹿十二号，周五之前别说出去", wang), message("oc_wang", "m2", "好的，明天见", mei)]);
    const chat = (await one<{ id: string }>(app.db, "select id from sources where uri = 'lark:oc_wang'"))!.id;
    const w = await freezeWorld({ home: app.home }, own, { name: "小梅", spaces: [mine], user: "mei" });
    expect(readRows(own, w.id, "lark_messages")).toHaveLength(2);
    await restoreWorld(own, w.id, fresh());
    // The chat as a text, its messages as rows, and the assembled copy.
    expect(holding(own, "乌木长颈鹿").length).toBeGreaterThanOrEqual(3);
    const text = readRows<{ id: string; text: { $blob: string } }>(own, w.id, "sources").find((r) => r.id === short)!.text.$blob;

    const e = await confirm(app, "mei", { scope: { kind: "sources", sources: [{ id: letter }, { id: short }, { id: chat }] } });
    await goOn(app);
    expect([holding(own, "青石板七号"), holding(own, "乌木长颈鹿"), worldText(own, text)]).toEqual([[], [], null]);
    expect(existsSync(join(own, "cache"))).toBe(false);
    const without = fresh();
    await restoreWorld(own, w.id, without);
    expect(await rowsOf(without, `select id from sources where id in ('${letter}', '${short}', '${chat}')`)).toEqual([]);
    expect(await rowsOf(without, "select title from sources")).toContainEqual({ title: "小梅的笔记" });

    await undo(app, "mei", e.id);
    expect(worldText(own, text)).toBe("从七号门进");
    const back = fresh();
    await restoreWorld(own, w.id, back);
    expect(await rowsOf(back, `select text from sources where id = '${letter}'`)).toEqual([{ text: `${gone}。` }]);
    expect(await rowsOf(back, "select count(*) n from lark_messages")).toEqual([{ n: 2 }]);
  }, 120_000);

  it("备份不是 SQLite 的说得明白", async () => {
    const empty = fresh();
    mkdirSync(empty);
    await expect(freezeWorld({ home: empty }, evals, scope)).rejects.toThrow("没有 omem.db");
    expect(second.supersedes).toBe(first.id);
  });
});
