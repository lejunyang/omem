import { afterEach, expect, it } from "vitest";
import { notify } from "../../../../src/kernel/asks/notify.ts";
import { notificationCard } from "../../../../src/adapters/channels/lark/cards/notification-cards.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

const color = (card: unknown) => (card as { header?: { template?: string } }).header?.template;

it("a card waiting on the owner is orange, and turns green once updated as settled", async () => {
  const app = await testApp(); apps.push(app);
  const asked = await notify(app, { userId: "owner", title: "某工具需要授权", body: "打开链接登录", tone: "warning" });
  expect(color(await notificationCard(app, asked))).toBe("orange");
  // Updated without a tone: an update of a warning card means it is settled.
  const done = await notify(app, { userId: "owner", title: "某工具已授权", body: "已恢复查询", replaces: asked.id });
  expect(done.tone).toBe("done");
  expect(color(await notificationCard(app, done))).toBe("green");
  // Still waiting: it says so.
  const again = await notify(app, { userId: "owner", title: "某工具需要授权", body: "链接过期，重新登录", tone: "warning" });
  expect((await notify(app, { userId: "owner", title: "还在等授权", body: "", replaces: again.id, tone: "warning" })).tone).toBe("warning");
  // Plain notifications keep the default look.
  expect(color(await notificationCard(app, await notify(app, { userId: "owner", title: "普通提醒", body: "x" })))).toBe("blue");
});
