import { expect, it } from "vitest";
import { one } from "../../../src/core/db.ts";
import { createSpace } from "../../../src/core/spaces.ts";
import { embedPending, setEmbedderForTests } from "../../../src/context/search/vectors/embeddings.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { fakeEmbedder, testApp } from "../../helpers.ts";

it("leaves the chunks of a worktree index unembedded: they are searched by text while the review lasts", async () => {
  const app = await testApp();
  app.config.embeddings.provider = "local";
  setEmbedderForTests(fakeEmbedder());
  try {
    await createSpace(app, { id: "wt-r1-shop-api", name: "订单服务 · 分支 feature/refund", kind: "repo" });
    await upsertSource(app, { spaceId: "personal", kind: "note", uri: "note", title: "退款", text: "退款只按未发货的行计算。" });
    await upsertSource(app, { spaceId: "wt-r1-shop-api", kind: "code", uri: "refund.ts", title: "refund.ts", text: "export const refund = (lines) => lines.filter((l) => !l.shipped);\n" });
    while (await embedPending(app)) {}
    const left = async (space: string) => (await one<{ n: number }>(app.db, "select count(*) n from chunks where embedding is null and space_id = ?", space))!.n;
    expect(await left("personal")).toBe(0);
    expect(await left("wt-r1-shop-api")).toBeGreaterThan(0);
  } finally {
    setEmbedderForTests(null);
    app.db.close();
  }
});
