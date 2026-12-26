import { expect, it } from "vitest";
import "../../../../src/app/module-code.ts";
import { callTool, type ToolContext } from "../../../../src/agents/tools.ts";
import { createSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { writePage } from "../../../../src/context/wiki/store.ts";
import { testApp } from "../../../helpers.ts";

it("opens the page a wrong path can only mean, and names the ones it may mean", async () => {
  const app = await testApp();
  for (const [id, name] of [["shop-web", "商城前端"], ["shop-api", "商城后端"], ["pay", "示例支付"]]) await createSpace(app, { id, name, kind: "project" });
  const page = (space: string, slug: string, title: string) => writePage(app, space, slug, { meta: { title, summary: "" }, body: `## 说明\n${title}的正文。` }, { commit: false });
  await page("shop-web", "flows/refund", "退款流程");
  await page("shop-web", "overview", "前端总览");
  await page("shop-api", "modules/orders", "订单模块");
  await page("pay", "modules/orders", "支付里的订单");
  await page("pay", "modules/settle", "结算模块");
  const ctx: ToolContext = { app, runId: null, spaceId: "shop-web", spaces: null, tools: null, actor: "agent", userId: "owner" };
  const read = async (args: Record<string, unknown>, over: Partial<ToolContext> = {}) => callTool({ ...ctx, ...over }, "read_page", args);

  // The folder is wrong, the name is there once.
  const moved = await read({ page: "shop-web/modules/refund" });
  expect(moved).toMatchObject({ isError: false, text: expect.stringContaining("页面 shop-web/flows/refund（没有 shop-web/modules/refund，打开的是名字相同的这一页）") });
  expect(moved.text).toContain("退款流程的正文。");
  // A link followed from another space's page, written without its space.
  expect((await read({ page: "modules/settle" })).text).toContain("页面 pay/modules/settle（没有 shop-web/modules/settle");
  // …but a space that was named is taken at its word.
  expect(await read({ page: "shop-web/modules/settle" })).toMatchObject({ isError: true, text: expect.stringContaining("页面不存在：shop-web/modules/settle。名字相同的：pay/modules/settle") });
  // Two it may be: said, not guessed. With one of them out of reach it is the other.
  expect(await read({ page: "modules/orders" })).toMatchObject({ isError: true, text: expect.stringContaining("名字相同的：pay/modules/orders、shop-api/modules/orders") });
  expect((await read({ page: "modules/orders" }, { spaces: ["shop-web", "shop-api"] })).text).toContain("页面 shop-api/modules/orders（没有");
  // A name every Wiki has says nothing.
  expect(await read({ page: "overview", space: "pay" })).toMatchObject({ isError: true, text: expect.stringMatching(/页面不存在：pay\/overview。名字相同的：shop-web\/overview$/) });
  expect((await read({ page: "modules/overview", space: "shop-web" })).text).toMatch(/页面不存在：shop-web\/modules\/overview$/);
  expect((await read({ page: "modules/nowhere" })).text).toMatch(/页面不存在：shop-web\/modules\/nowhere$/);
  // Never one the person may not read.
  await createUser(app, { id: "mei", name: "小梅" });
  await addMember(app, "shop-web", "mei", "editor");
  expect((await read({ page: "modules/settle" }, { userId: "mei" })).text).toMatch(/页面不存在：shop-web\/modules\/settle$/);
  app.db.close();
});
