import { afterEach, describe, expect, it } from "vitest";
import "../../../../src/main.ts";
import { remember, supersede } from "../../../../src/context/memory/store.ts";
import { closeReadProcess } from "../../../../src/context/search/read-process.ts";
import { search, type SearchOptions } from "../../../../src/context/search/search.ts";
import { embedPendingAsks, embedPendingMemories, embedPendingPages, resetEmbedder, setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { changeRange } from "../../../../src/context/shared/range.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { createUser, personalSpaceId } from "../../../../src/core/users.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { testApp } from "../../../helpers.ts";

type App = Awaited<ReturnType<typeof testApp>>;
const apps: App[] = [];
afterEach(() => {
  syncModules({});
  resetEmbedder();
  for (const app of apps.splice(0)) { closeReadProcess(app); app.db.close(); }
});

const QUESTION = "为什么连不上网关";
// How near a text is to the question, by what it is about; no two alike, so that no order is left to chance.
const NEAR: [about: string, score: number][] = [["连不上网关", 1], ["证书过期", 0.9], ["握手失败", 0.8], ["请求超时", 0.7]];
const embedder = { id: "test:memories", async embed(texts: string[]) {
  return texts.map((t) => { const x = NEAR.find(([about]) => t.includes(about))?.[1] ?? 0; return new Float32Array([x, Math.sqrt(1 - x * x)]); });
} };
async function setup() {
  const app = await testApp();
  apps.push(app);
  app.config.embeddings.provider = "local";
  app.config.rerank.enabled = false;
  setEmbedderForTests(embedder);
  const note = (content: string, more: { asks?: string[]; spaceId?: string } = {}) => remember(app, { spaceId: "personal", kind: "fact", content, ...more });
  const find = (more: Partial<SearchOptions> = {}) => search(app, QUESTION, { userId: "owner", limit: 20, ...more });
  const ids = async (more: Partial<SearchOptions> = {}) => (await find(more)).map((h) => h.id).sort();
  return { app, note, find, ids };
}
async function embedAll(app: App) {
  for (const embed of [embedPendingAsks, embedPendingMemories, embedPendingPages]) while (await embed(app)) {}
}

describe("memories found by what they mean", () => {
  it("one without questions, in a library that has no question and no page; not while memories are switched off", async () => {
    const { app, note, find } = await setup();
    await note("报销单每周五之前交");
    const m = await note("证书过期后要重新签发");
    await embedAll(app);
    const [first] = await find();
    expect(first).toMatchObject({ type: "memory", id: m.id, via: ["记忆语义"] });
    expect(first.matchedAsk).toBeUndefined();
    syncModules({ context: { disabled: ["memory"] } });
    expect(await find()).toEqual([]);
  });

  it("each by the nearest of its text and its questions, and says which; one found by a question keeps its place", async () => {
    const { app, note, find } = await setup();
    const plain = await note("换完证书还是握手失败");
    const both = await note("证书过期以后谁都进不来", { asks: ["握手失败怎么办"] });
    const asked = await note("先核对路由表", { asks: ["连不上网关先看什么"] });
    const page = await writePage(app, "personal", "gateway", { meta: { title: "排查手册" }, body: "先看请求超时的日志。" }, { commit: false });
    await embedAll(app);
    // The lane alone: the words of a question would find its memory too.
    const hits = await find({ routes: { text: false } });
    expect(hits.map((h) => [h.id, h.via, h.matchedAsk])).toEqual([
      [asked.id, ["问法语义"], "连不上网关先看什么"],
      [both.id, ["记忆语义"], undefined],
      [plain.id, ["记忆语义"], undefined],
      [page.id, ["页面语义"], undefined],
    ]);
  });

  it("only those of the spaces asked for, in force, and not someone else's private ones", async () => {
    const { app, note, ids } = await setup();
    await createSpace(app, { id: "elsewhere", name: "项目乙", kind: "project" });
    await createUser(app, { id: "writer", name: "小王" });
    const his = personalSpaceId("writer");
    const here = await note("证书过期后要重新签发"), there = await note("证书过期先找运维", { spaceId: "elsewhere" }), own = await note("证书过期那天我值班", { spaceId: his });
    const old = await note("证书过期前一周会发邮件");
    await embedAll(app);
    const now = await supersede(app, old.id, { content: "证书过期前一个月会发邮件" });
    await embedAll(app);
    expect(await ids()).toEqual([here.id, there.id, own.id, now.id].sort());
    expect(await ids({ spaces: ["personal"] })).toEqual([here.id, now.id].sort());
    expect(await ids({ spaces: ["personal"], includeHistory: true })).toEqual([here.id, now.id, old.id].sort());
    await changeRange(app, "writer", "memory", own.id, "private");
    expect(await ids()).toEqual([here.id, there.id, now.id].sort());
    expect(await ids({ userId: "writer", spaces: [his] })).toEqual([own.id]);
  });
});
