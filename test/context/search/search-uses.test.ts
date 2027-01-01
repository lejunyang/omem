import { afterEach, describe, expect, it } from "vitest";
import { type App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { search } from "../../../src/context/search/search.ts";
import { setRerankerForTests } from "../../../src/context/search/rerank.ts";
import { beginSearchLog, finishSearchLog, recordSearch, recordSearchCites, recordSearchOpen } from "../../../src/context/search/search-log.ts";
import { askAs } from "../../../src/loops/improve/worlds/retrieval/run.ts";
import { searchRun } from "../../../src/context/search/trace.ts";
import { pruneCandidates, unpackCandidates } from "../../../src/context/search/candidates.ts";
import { pruneUses } from "../../../src/context/search/uses/uses.ts";
import { embedPending, embedPendingRows, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { createRun, type RunKind } from "../../../src/kernel/agent/run/runs.ts";
import { hitFilter } from "../../../src/kernel/identity/visibility.ts";
import { testApp } from "../../helpers.ts";

// Each way of asking about the same thing is close to the others and far from what the material says.
const embedder = { id: "test:uses", async embed(texts: string[]) {
  return texts.map((t) => new Float32Array(/连不上|打不开/.test(t) ? [0.9, /打不开/.test(t) ? Math.sqrt(0.19) : -Math.sqrt(0.19), 0] : /有点像/.test(t) ? [0.5, Math.sqrt(0.75), 0] : [0, 0, 1]));
} };
async function setup() {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  app.config.rerank.enabled = false;
  setEmbedderForTests(embedder);
  for (const [id, name] of [["mei", "小梅"], ["lin", "小林"]] as const) await createUser(app, { id, name });
  await createSpace(app, { id: "team", name: "项目 A", kind: "project" });
  await createSpace(app, { id: "closed", name: "只有小梅能看", kind: "project" });
  for (const u of ["mei", "lin"]) await addMember(app, "team", u, "editor");
  await addMember(app, "closed", "mei", "editor");
  const doc = async (spaceId: string, uri: string, title: string, text: string) => (await upsertSource(app, { spaceId, kind: "doc", uri, title, text })).id;
  return { app,
    cited: await doc("team", "docs/cert", "证书手册", "证书每年换一次。\n到期前两周会发提醒。"),
    opened: await doc("team", "docs/dns", "域名解析", "解析记录改完十分钟生效。"),
    secret: await doc("closed", "docs/keys", "密钥清单", "密钥放在保险柜。") };
}
/** One turn that searched, opened and answered. */
async function turn(app: App, userId: string, query: string | string[], use: { cites?: string[]; opens?: string[]; conversationId?: string; kind?: RunKind }) {
  const queries = [query].flat();
  const r = await createRun(app, { kind: use.kind ?? "ask", title: queries[0], spaceId: "team", userId, input: use.conversationId ? { conversationId: use.conversationId } : {} });
  await beginSearchLog(app, { id: r.id, kind: r.kind, input: {}, userId, spaceId: "team" });
  for (const q of queries) await searchRun.run(r.id, () => recordSearch(app, q, undefined, []));
  for (const id of use.opens ?? []) await recordSearchOpen(app, r.id, `src:${id}`);
  await recordSearchCites(app, r.id, (use.cites ?? []).map((id) => `见 [材料](src:${id}#L1)。`).join("\n"));
  await finishSearchLog(app, r.id);
  return r.id;
}
const ready = async (app: App) => { while (await embedPending(app)) {} while (await embedPendingRows(app)) {} };
const found = async (app: App, userId: string, query: string, extra: object = {}) =>
  (await search(app, query, { userId, visible: await hitFilter(app, userId), only: ["sources"], ...extra })).filter((h) => h.via.includes("以往用过")).map((h) => h.sourceId);
afterEach(() => { resetEmbedder(); setRerankerForTests(null); });

describe("materials past questions came to rest on", () => {
  it("brings them back for a question put another way, the cited ones first", async () => {
    const { app, cited, opened } = await setup();
    await turn(app, "mei", "连不上怎么办", { cites: [cited], opens: [opened, cited] });
    expect(await all(app.db, "select user_id, text, cited, opened from search_uses")).toEqual([{ user_id: "mei", text: "连不上怎么办", cited: JSON.stringify([cited]), opened: JSON.stringify([opened]) }]);
    await ready(app);
    expect(await found(app, "lin", "页面打不开")).toEqual([cited, opened]);
    // Not alike enough to go by, and turned off.
    expect(await found(app, "lin", "有点像")).toEqual([]);
    expect(await found(app, "lin", "页面打不开", { routes: { uses: false } })).toEqual([]);
    expect(await found(app, "lin", "页面打不开", { spaces: ["personal"] })).toEqual([]);
    app.db.close();
  });

  it("counts a turn once, by the nearest of what it searched with", async () => {
    const { app, cited, opened } = await setup();
    await turn(app, "mei", ["连不上怎么办", "还是连不上", "换个网关也连不上"], { cites: [opened] });
    for (const q of ["连不上别的", "今天连不上"]) await turn(app, "mei", q, { cites: [cited] });
    await ready(app);
    expect(await found(app, "lin", "页面打不开")).toEqual([cited, opened]);
    app.db.close();
  });

  it("gives nobody a material they may not read", async () => {
    const { app, secret, cited } = await setup();
    await turn(app, "mei", "连不上怎么办", { cites: [secret, cited] });
    await ready(app);
    expect((await found(app, "mei", "页面打不开")).sort()).toEqual([secret, cited].sort());
    expect(await found(app, "lin", "页面打不开")).toEqual([cited]);
    app.db.close();
  });

  it("leaves out the conversation's own turns, guests' turns, and turns that used nothing", async () => {
    const { app, cited } = await setup();
    await turn(app, "mei", "连不上怎么办", { cites: [cited], conversationId: "c1" });
    await ready(app);
    expect(await found(app, "mei", "页面打不开", { conversationId: "c1" })).toEqual([]);
    expect(await found(app, "mei", "页面打不开", { conversationId: "c2" })).toEqual([cited]);
    await turn(app, "lin", "连不上别的", {});
    await turn(app, "lin", "连不上又一个", { cites: [cited], kind: "guest" });
    expect((await one<{ n: number }>(app.db, "select count(*) n from search_uses"))!.n).toBe(1);
    app.db.close();
  });

  it("独立评测不用历史，经验评测只看提问前该读者其他会话的记录", async () => {
    const { app, cited, opened, secret } = await setup();
    await turn(app, "lin", "连不上怎么办", { cites: [cited], conversationId: "original" });
    await turn(app, "mei", "连不上怎么办", { cites: [cited], conversationId: "other" });
    await turn(app, "lin", "连不上怎么办", { cites: [cited] });
    await turn(app, "lin", "连不上怎么办", { cites: [opened, secret], conversationId: "previous" });
    const later = await turn(app, "lin", "连不上怎么办", { cites: [cited], conversationId: "later" });
    await run(app.db, "update search_uses set at = ?", "2026-01-01T00:00:00.000Z");
    await run(app.db, "update search_uses set at = ? where run_id = ?", "2026-01-02T00:00:00.000Z", later);
    await ready(app);
    const read = async (experienceBefore?: string) => {
      const r = await askAs(app, "lin", "页面打不开", ["team"], {
        experienceBefore, conversationId: "original", only: ["sources"], routes: { vector: false, fts: false, uses: true },
      });
      expect(r.late).toEqual([]);
      return r.hits.map(h => h.sourceId);
    };
    expect(await read()).toEqual([]);
    expect(await read("2026-01-01T00:00:00.000Z")).toEqual([]);
    expect(await read("2026-01-02T00:00:00.000Z")).toEqual([opened]);
    app.db.close();
  });

  it("keeps what a search chose from, more than it gave, and which of it the turn then used", async () => {
    const { app, cited, opened, secret } = await setup();
    app.config.rerank.enabled = true;
    // The passage about names first, whatever the lanes said.
    setRerankerForTests((_, texts) => texts.map((t) => (/解析/.test(t) ? 0.9 : /证书/.test(t) ? 0.4 : 0.1)));
    const ask = async (userId: string, kind: RunKind = "ask") => {
      const r = await createRun(app, { kind, title: "问证书", spaceId: "team", userId, input: {} });
      await beginSearchLog(app, { id: r.id, kind, input: {}, userId, spaceId: "team" });
      await searchRun.run(r.id, async () => search(app, "证书 解析 密钥", { userId, visible: await hitFilter(app, userId), only: ["sources"], limit: 1 }));
      return r.id;
    };
    const rows = (runId: string) => all<{ kind: string; shown: number; list: string; used: string | null }>(app.db, "select kind, shown, list, used from search_candidates where run_id = ?", runId);
    const mine = await ask("mei"), [row] = await rows(mine), list = unpackCandidates(row.list);
    expect(row).toMatchObject({ kind: "search", shown: 1, used: null });
    expect(list.map((c) => c.ref)).toEqual([`src:${opened}`, `src:${cited}`, `src:${secret}`]);
    expect(list[0]).toMatchObject({ line: 1, rerank: 0.9, lanes: { 全文: expect.any(Number) } });
    expect(list[0].age).toBeLessThan(1);
    // Given one, it went on to open the one shown and cite the one that was not.
    await recordSearchOpen(app, mine, `src:${opened}`);
    await recordSearchCites(app, mine, `见 [材料](src:${cited}#L1)。`);
    await finishSearchLog(app, mine);
    expect(JSON.parse((await rows(mine))[0].used!)).toEqual([[0, 1], [1, 2]]);
    // Only what this person may see was ever chosen from; a guest's turn is not kept.
    expect(unpackCandidates((await rows(await ask("lin")))[0].list).map((c) => c.ref)).not.toContain(`src:${secret}`);
    expect(await rows(await ask("lin", "guest"))).toEqual([]);
    expect(await pruneCandidates(app)).toBe(0);
    expect(await pruneCandidates(app, Date.now() + 91 * 86_400_000)).toBe(2);
    app.db.close();
  });

  it("forgets a deleted material at once and a search after its time", async () => {
    const { app, cited, opened } = await setup();
    await turn(app, "mei", "连不上怎么办", { cites: [cited, opened] });
    await ready(app);
    await run(app.db, "update sources set deleted_at = ? where id = ?", new Date().toISOString(), cited);
    expect(await found(app, "lin", "页面打不开")).toEqual([opened]);
    expect(await pruneUses(app)).toBe(0);
    expect(await pruneUses(app, Date.now() + 91 * 86_400_000)).toBe(1);
    expect(await found(app, "lin", "页面打不开")).toEqual([]);
    expect(await all(app.db, "select text from search_rows where kind = 'uses'")).toEqual([]);
    app.db.close();
  });
});
