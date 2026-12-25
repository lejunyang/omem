import { afterEach, describe, expect, it } from "vitest";
import { type App } from "../../../src/core/app.ts";
import { all, one, run } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../src/core/users.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { search } from "../../../src/context/search/search.ts";
import { beginSearchLog, finishSearchLog, recordSearch, recordSearchCites, recordSearchOpen } from "../../../src/context/search/search-log.ts";
import { searchRun } from "../../../src/context/search/trace.ts";
import { pruneUses } from "../../../src/context/search/uses/uses.ts";
import { embedPending, embedPendingUses, resetEmbedder, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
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
async function turn(app: App, userId: string, query: string, use: { cites?: string[]; opens?: string[]; conversationId?: string; kind?: RunKind }) {
  const r = await createRun(app, { kind: use.kind ?? "ask", title: query, spaceId: "team", userId, input: use.conversationId ? { conversationId: use.conversationId } : {} });
  await beginSearchLog(app, { id: r.id, kind: r.kind, input: {}, userId, spaceId: "team" });
  await searchRun.run(r.id, () => recordSearch(app, query, undefined, []));
  for (const id of use.opens ?? []) await recordSearchOpen(app, r.id, `src:${id}`);
  await recordSearchCites(app, r.id, (use.cites ?? []).map((id) => `见 [材料](src:${id}#L1)。`).join("\n"));
  await finishSearchLog(app, r.id);
  return r.id;
}
const ready = async (app: App) => { while (await embedPending(app)) {} while (await embedPendingUses(app)) {} };
const found = async (app: App, userId: string, query: string, extra: object = {}) =>
  (await search(app, query, { userId, visible: await hitFilter(app, userId), types: ["chunk"], ...extra })).filter((h) => h.via.includes("以往用过")).map((h) => h.sourceId);
afterEach(resetEmbedder);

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

  it("forgets a deleted material at once and a search after its time", async () => {
    const { app, cited, opened } = await setup();
    await turn(app, "mei", "连不上怎么办", { cites: [cited, opened] });
    await ready(app);
    await run(app.db, "update sources set deleted_at = ? where id = ?", new Date().toISOString(), cited);
    expect(await found(app, "lin", "页面打不开")).toEqual([opened]);
    expect(await pruneUses(app)).toBe(0);
    expect(await pruneUses(app, Date.now() + 91 * 86_400_000)).toBe(1);
    expect(await found(app, "lin", "页面打不开")).toEqual([]);
    app.db.close();
  });
});
