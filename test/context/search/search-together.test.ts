import { expect, it, vi } from "vitest";
import "../../../src/app/module-code.ts";
import { remember } from "../../../src/context/memory/store.ts";
import { closeReadProcess, readProcess } from "../../../src/context/search/read-process.ts";
import { search } from "../../../src/context/search/search.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { testApp } from "../../helpers.ts";

/** One search with its reads held back: what it asked for before any of them answered, and what came of it. */
async function held(run: () => ReturnType<typeof search>, app: Awaited<ReturnType<typeof testApp>>, fail?: string) {
  const asked: string[] = [], pool = readProcess(app), request = pool.request.bind(pool);
  let open!: () => void;
  const gate = new Promise<void>((done) => { open = done; });
  const spy = vi.spyOn(pool, "request").mockImplementation(async (job, budgetMs) => {
    const stage = "stage" in job && job.stage ? job.stage : job.op;
    asked.push(stage);
    await gate;
    if (stage === fail) throw new Error("broken");
    return request(job, budgetMs) as never;
  });
  try {
    const running = run();
    running.catch(() => {});
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    await new Promise((done) => setTimeout(done, 50));
    const first = [...asked];
    open();
    return { first, asked, hits: await running };
  } finally { spy.mockRestore(); }
}

it("asks for the passages by their words while it asks for the rest, one after the other", async () => {
  const app = await testApp();
  app.config.embeddings.provider = "none";
  app.config.rerank.enabled = false;
  try {
    await upsertSource(app, { spaceId: "personal", kind: "note", uri: "sample", title: "退款", text: "退款申请先审核 refundPayment" });
    await remember(app, { spaceId: "personal", kind: "fact", subject: "退款", content: "退款申请要先审核" });
    const ask = () => search(app, "退款 refundPayment", { userId: "owner" });
    const plain = await ask();
    expect(plain.map((h) => h.type)).toEqual(["chunk", "memory"]);
    const { first, asked, hits } = await held(ask, app);
    expect(first).toEqual(["fts", "symbol"]);
    expect(asked).toEqual(["fts", "symbol", "rows", "rows", "memories.open", "names"]);
    expect(hits).toEqual(plain);
    // A failure other than a timeout still reaches the caller, whichever of them it is in.
    await expect(held(ask, app, "fts")).rejects.toThrow("broken");
    await expect(held(ask, app, "rows")).rejects.toThrow("broken");
    await expect(held(ask, app, "memories.open")).rejects.toThrow("broken");
  } finally { closeReadProcess(app); app.db.close(); }
}, 60_000);
