import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import "../../../../src/app/context-list.ts";
import type { App } from "../../../../src/core/app.ts";
import { remember } from "../../../../src/context/memory/store.ts";
import { searchKinds } from "../../../../src/context/search/rows/kinds.ts";
import { embeddingStatus, encodeAll, resetEmbedder, setEmbedderForTests, startEncoding } from "../../../../src/context/search/vectors/embeddings.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { settleContextState } from "../../../../src/kernel/modules/context-state.ts";
import { testApp } from "../../../helpers.ts";
import { backlog, waiting } from "./backlog.ts";

/** 每次送给模型的那一批，按先后；算一批用 `slow` 毫秒。 */
const sent: string[][] = [];
let slow = 0, app: App, open = false;
const saw = (text: string) => sent.some((batch) => batch.some((t) => t.includes(text)));
const page = (slug: string, body: string) => writePage(app, "personal", slug, { meta: { title: slug }, body }, { commit: false });
const note = (content: string) => remember(app, { spaceId: "personal", kind: "fact", content });
const close = () => { if (open) app.db.close(); open = false; };
beforeEach(async () => {
  app = await testApp();
  open = true;
  app.config.embeddings.provider = "local";
  sent.length = 0;
  slow = 0;
  setEmbedderForTests({
    id: "test:backlog",
    async embed(texts) { sent.push(texts); await sleep(slow); return texts.map(() => new Float32Array([0, 1])); },
  });
});
afterEach(() => {
  settleContextState({ modules: [], off: [], disabled: [] });
  resetEmbedder();
  close();
  vi.restoreAllMocks();
});

it("片段积压几千条时，一页和一条记忆头几批就算完，算着的时候来的也不等积压算空；关库就停", async () => {
  const warn = vi.spyOn(console, "warn");
  slow = 40;
  await backlog(app, "personal", "笔记", 4_000);
  await page("refund", "退款走原路返回。");
  await note("退款时限是七天。");
  startEncoding(app);
  await vi.waitFor(() => expect(sent.length).toBeGreaterThan(2), { timeout: 20_000 });
  expect(sent.slice(0, 3).map((batch) => batch.join("\n"))).toEqual(expect.arrayContaining(["退款走原路返回", "退款时限是七天", "笔记 第"].map((said) => expect.stringContaining(said))));

  await page("expense", "报销要附发票。");
  await note("报销时限是三十天。");
  await vi.waitFor(() => expect(saw("报销要附发票") && saw("报销时限是三十天")).toBe(true), { timeout: 20_000 });
  expect(await waiting(app)).toBeGreaterThan(500);

  close();
  const batches = sent.length;
  await sleep(300);
  expect(sent).toHaveLength(batches);
  expect(warn.mock.calls.flat().join("\n")).not.toContain("没有算成");
});

it("关掉的一类不算，也不算进还差多少，打开以后补上；算空积压用的批数和以前一样", async () => {
  await backlog(app, "personal", "笔记", 300);
  await note("退款时限是七天。");
  settleContextState({ modules: [], off: [], disabled: ["memory"] });
  const status = await embeddingStatus(app);
  // 片段、整理结果、以往用过各一条，其余检索得到的一类一条。
  expect(status.queues.map((q) => q.id).sort()).toEqual(["chunks", "findings", "uses", ...searchKinds().map((k) => k.kind).filter((kind) => kind !== "memory")].sort());
  expect(status.pending).toBe(300);
  await encodeAll(app);
  expect(sent.map((batch) => batch.length)).toEqual([...Array.from({ length: 9 }, () => 32), 12]);
  expect(await waiting(app, "search_rows")).toBe(1);
  settleContextState({ modules: [], off: [], disabled: [] });
  await encodeAll(app);
  expect(await waiting(app, "search_rows")).toBe(0);
});
