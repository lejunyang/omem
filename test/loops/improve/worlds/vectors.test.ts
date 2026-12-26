import { afterEach, expect, it } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { closeReadProcess } from "../../../../src/context/search/read-process.ts";
import { setEmbedderForTests } from "../../../../src/context/search/vectors/embeddings.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { embedWorld } from "../../../../src/loops/improve/worlds/vectors.ts";
import { safeConfig } from "../../../../src/loops/improve/worlds/settings.ts";
import { fakeEmbedder, testApp } from "../../../helpers.ts";

let app: App | undefined;
afterEach(() => { setEmbedderForTests(null); if (app) { closeReadProcess(app); app.db.close(); } app = undefined; });

async function library() {
  app = await testApp();
  app.config.embeddings = { ...app.config.embeddings, provider: "local" };
  for (let i = 0; i < 70; i++) await upsertSource(app, { spaceId: "personal", kind: "doc", uri: `note-${i}`, title: `笔记 ${i}`, text: `第 ${i} 条：报销先交单据。` });
  await writePage(app, "personal", "guide", { meta: { title: "差旅指南", asks: ["住宿上限是多少"] }, body: "每晚五百元。" }, { actor: "agent", commit: false });
  await remember(app, { spaceId: "personal", kind: "fact", content: "差旅住宿每晚上限五百元", createdBy: "user" });
  const old = await remember(app, { spaceId: "personal", kind: "fact", content: "周五之前交单据", createdBy: "user" });
  await run(app.db, "update memories set status = 'retracted' where id = ?", old.id);
  return app;
}
const without = async (a: App) => (await one<{ n: number }>(a.db, `select (select count(*) from chunks where embedding is null) + (select count(*) from memories where embedding is null and status = 'active')
  + (select count(*) from ask_vectors where embedding is null) n`))!.n;

it("gives every passage, memory in use and question its vector, more than one batch of them", async () => {
  const a = await library();
  setEmbedderForTests(fakeEmbedder());
  expect(await without(a)).toBeGreaterThan(70);
  await embedWorld(a);
  expect(await without(a)).toBe(0);
});

it("says so when the model gives up, rather than leaving a library that searches by words alone", async () => {
  const a = await library();
  setEmbedderForTests({ id: "test:broken", async embed() { throw new Error("模型没有加载"); } });
  await expect(embedWorld(a)).rejects.toThrow(/向量没有算完：还差 \d+ 条/);
});

it("an assembled library uses vectors only when a model on this machine is named, whatever the source used", () => {
  const settings = { embeddings: { provider: "api", model: "text-embedding", dimensions: 1024 } };
  expect(safeConfig(settings).embeddings).toMatchObject({ provider: "none" });
  expect(safeConfig(settings, "Xenova/bge-small-zh-v1.5").embeddings).toEqual({ provider: "local", model: "Xenova/bge-small-zh-v1.5" });
});
