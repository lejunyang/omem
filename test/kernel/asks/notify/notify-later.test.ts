import { seqEach, seqMap } from "../../../../src/core/seq.ts";
import { afterEach, expect, it } from "vitest";
import { one, run } from "../../../../src/core/db.ts";
import { addNotificationSink, gistOf, laterSlot, laterSummary, listNotifications, notify, releaseLater, type Notification } from "../../../../src/kernel/asks/notify.ts";
import { testApp } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { for (const app of apps.splice(0)) app.db.close(); });

// Sinks are process-wide: one for the file, telling apart by the notification's own text.
const pushed: Notification[] = [];
addNotificationSink((n) => void pushed.push(n));
const sentIn = (mark: string) => pushed.filter((n) => n.title.includes(mark) || n.body.includes(mark));
const at = (h: number, m = 0) => new Date(2026, 10, 16, h, m);

async function setup() {
  const app = await testApp();
  apps.push(app);
  return app;
}

it("names the latest set time of day that has passed", async () => {
  const app = await setup();
  expect(laterSlot(app, at(8, 0))).toBeNull();
  expect(laterSlot(app, at(9, 30))).toBe("2026-11-16 09:30");
  expect(laterSlot(app, at(13, 29))).toBe("2026-11-16 09:30");
  expect(laterSlot(app, at(23, 59))).toBe("2026-11-16 18:30");
  app.config.notify.laterTimes = [];
  expect(laterSlot(app, at(12, 0))).toBeNull();
});

it("holds a later notification for the next set time; one or two then go out as they are", async () => {
  const app = await setup();
  const a = await notify(app, { userId: "owner", title: "A1 抽检报告", urgency: "later" });
  await notify(app, { userId: "owner", title: "A1 现在要看的", urgency: "normal" });
  expect(sentIn("A1").map((n) => n.title)).toEqual(["A1 现在要看的"]);
  // In the list at once, and unread on the web until it goes out.
  expect((await listNotifications(app, "owner")).find((n) => n.id === a.id)).toMatchObject({ held: 1, unread: true });
  // Before the first time of day: nothing; at it: sent as itself, once.
  expect(await releaseLater(app, at(8, 0))).toBe(0);
  expect(await releaseLater(app, at(9, 40))).toBe(1);
  expect(sentIn("A1").map((n) => [n.title, n.urgency])).toEqual([["A1 现在要看的", "normal"], ["A1 抽检报告", "normal"]]);
  expect(await releaseLater(app, at(9, 55))).toBe(0);
  // The next one waits for the next time of day.
  await notify(app, { userId: "owner", title: "A1 第二份", urgency: "later" });
  expect(await releaseLater(app, at(10, 30))).toBe(0);
  expect(await releaseLater(app, at(13, 30))).toBe(1);
});

it("sends several as one list, and lets go of read and stale ones", async () => {
  const app = await setup();
  const made = await seqMap(["B2 一", "B2 二", "B2 三", "B2 已读", "B2 太旧"], (title) => notify(app, { userId: "owner", title, urgency: "later" }));
  await run(app.db, "update notifications set read_at = ? where id = ?", new Date().toISOString(), made[3].id);
  await run(app.db, "update notifications set at = ? where id = ?", new Date(at(9, 0).getTime() - 3 * 86400_000).toISOString(), made[4].id);
  expect(await releaseLater(app, at(18, 30))).toBe(3);
  const list = sentIn("B2");
  expect(list).toHaveLength(1);
  expect(list[0].title).toBe("这段时间的 3 条进展");
  expect(list[0].body).toBe("- **B2 一**\n- **B2 二**\n- **B2 三**");
  expect(list[0].bundle).toEqual(made.slice(0, 3).map((n) => n.id));
  // The listed ones count as delivered; none is held any more.
  const rows = await listNotifications(app, "owner");
  for (const n of made.slice(0, 3)) expect(rows.find((r) => r.id === n.id)).toMatchObject({ unread: false, pushed: { channel: "bundle" } });
  expect((await one<{ n: number }>(app.db, "select count(*) n from notifications where json_extract(context, '$.held') = 1"))?.n).toBe(0);
});

it("names only the newest twelve in a long list and counts the rest", async () => {
  const app = await setup();
  const made = await seqMap(Array.from({ length: 15 }), (_, i) => notify(app, { userId: "owner", title: `F6 第 ${String(i + 1).padStart(2, "0")} 条`, urgency: "later" }));
  // Same millisecond otherwise: spread them out so "newest" is unambiguous.
  await seqEach(made, (n, i) => run(app.db, "update notifications set at = ? where id = ?", new Date(at(9, 0).getTime() + i * 60_000).toISOString(), n.id));
  expect(await releaseLater(app, at(18, 30))).toBe(15);
  const [list] = sentIn("F6");
  expect(list.title).toBe("这段时间的 15 条进展");
  expect(list.body.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(12);
  expect(list.body).not.toContain("F6 第 03 条");
  expect(list.body).toContain("- **F6 第 04 条**\n");
  expect(list.body).toContain("更早的 3 条在网页的通知里。");
  // All fifteen count as delivered with it.
  expect(list.bundle).toHaveLength(15);
});

it("sends later ones at once when no times are set, and never holds the newer state of a card already sent", async () => {
  const app = await setup();
  app.config.notify.laterTimes = [];
  await notify(app, { userId: "owner", title: "C3 直接发", urgency: "later" });
  expect(sentIn("C3")).toHaveLength(1);
  app.config.notify.laterTimes = ["09:30"];
  const first = await notify(app, { userId: "owner", title: "C3 待授权", urgency: "normal" });
  await notify(app, { userId: "owner", title: "C3 已授权", urgency: "later", replaces: first.id });
  expect(sentIn("C3").map((n) => n.title)).toEqual(["C3 直接发", "C3 待授权", "C3 已授权"]);
});

it("lets go at once when asked to (the owner just came out of a meeting), without using up the next time of day", async () => {
  const app = await setup();
  await notify(app, { userId: "owner", title: "E5 会上攒的", urgency: "later" });
  expect(await releaseLater(app, at(8, 0))).toBe(0);
  expect(await releaseLater(app, at(8, 5), { now: true })).toBe(1);
  expect(sentIn("E5").map((n) => n.title)).toEqual(["E5 会上攒的"]);
  // The 09:30 slot still works for what comes after.
  await notify(app, { userId: "owner", title: "E5 之后的", urgency: "later" });
  expect(await releaseLater(app, at(9, 40))).toBe(1);
});

it("lets go of what was held once the times of day are cleared", async () => {
  const app = await setup();
  await notify(app, { userId: "owner", title: "D4 攒着的", urgency: "later" });
  expect(sentIn("D4")).toHaveLength(0);
  app.config.notify.laterTimes = [];
  expect(await releaseLater(app, at(7, 0))).toBe(1);
  expect(sentIn("D4").map((n) => n.title)).toEqual(["D4 攒着的"]);
  expect(await releaseLater(app, at(7, 5))).toBe(0);
});

it("says in each line of the list what the notification is about, not only its title", async () => {
  const app = await setup();
  const made = [
    await notify(app, { userId: "owner", title: "G7 技能「退款对账」更新了", urgency: "later", link: "#/ui/ask_demo",
      body: "[看完整对照](#/ui/ask_demo)　[现在的全文](#/agents?tab=skills&name=demo)\n\n整理记忆与页面：对账改按结算日汇总，原来按下单日的做法不再用。之后的周报照这个口径出。\n\n改动：SKILL.md · 加了 3 段" }),
    await notify(app, { userId: "owner", title: "G7 CI 通过：示例商城 main", urgency: "later", body: "提交 abc1234 的 5 项检查都过了", link: "https://ci.example.com/run/1" }),
    await notify(app, { userId: "owner", title: "G7 没有正文的", urgency: "later" }),
  ];
  expect(await releaseLater(app, at(18, 30))).toBe(3);
  const [list] = sentIn("G7");
  expect(list.body.split("\n")).toEqual([
    "- **G7 技能「退款对账」更新了**：整理记忆与页面：对账改按结算日汇总，原来按下单日的做法不再用",
    "- [G7 CI 通过：示例商城 main](https://ci.example.com/run/1)：提交 abc1234 的 5 项检查都过了",
    "- **G7 没有正文的**",
  ]);
  expect(list.bundle).toEqual(made.map((n) => n.id));
  // With an address for the web, a line opens its own page.
  app.config.webUrl = "https://omem.example.com/";
  expect(laterSummary(app, [made[0]]).body).toContain("- [G7 技能「退款对账」更新了](https://omem.example.com/#/ui/ask_demo)：整理记忆");
});

it("takes the first line with words of its own as what a notification says", () => {
  const gist = (body: string, title = "标题") => gistOf({ title, body });
  // Link-only lines, bare labels and markup are passed over; links keep their words, references go.
  expect(gist("[看完整对照](#/ui/a)　[现在的全文](#/b)\n\n**结论**\n\n- 退款回调已经补上重试 [回调日志](src:s_demo#L3-L5)。别的没动。")).toBe("退款回调已经补上重试 回调日志");
  expect(gist("没有权限：\n- [差旅报销制度](https://tenant.larkoffice.com/docx/demo)（在《周会》里）")).toBe("差旅报销制度（在《周会》里）");
  expect(gist("https://example.com/a\n\n> 小王：`pnpm run check` 过了，可以合。")).toBe("小王：pnpm run check 过了，可以合");
  // The title said again is not what it says.
  expect(gist("按你对《退款》的指正，另外查了 3 页。\n- 其中 1 页已经改了", "按你对《退款》的指正，另外查了 3 页。")).toBe("其中 1 页已经改了");
  expect(gist("")).toBe("");
  expect(gist("一".repeat(80)).length).toBe(48);
});

it("keeps the newer state of a later one waiting in its place, and of one listed, for the next list", async () => {
  const app = await setup();
  const first = await notify(app, { userId: "owner", title: "H8 读了 3 篇", urgency: "later" });
  const second = await notify(app, { userId: "owner", title: "H8 读了 5 篇", urgency: "later", replaces: first.id });
  expect(sentIn("H8")).toHaveLength(0);
  expect((await listNotifications(app, "owner")).find((n) => n.id === second.id)).toMatchObject({ held: 1 });
  expect(await releaseLater(app, at(9, 40))).toBe(1);
  expect(sentIn("H8").map((n) => n.title)).toEqual(["H8 读了 5 篇"]);
  // One that went out as a line of a list has no card of its own to edit: its newer state waits for the next list.
  const listed = await seqMap(["H8 甲", "H8 乙", "H8 丙"], (title) => notify(app, { userId: "owner", title, urgency: "later" }));
  expect(await releaseLater(app, at(13, 30))).toBe(3);
  await notify(app, { userId: "owner", title: "H8 甲（更新）", urgency: "later", replaces: listed[0].id });
  expect(sentIn("H8 甲（更新）")).toHaveLength(0);
  expect(await releaseLater(app, at(18, 30))).toBe(1);
  expect(sentIn("H8 甲（更新）")).toHaveLength(1);
});

it("keeps in-app-only notifications from every channel at any hour, except as an edit of a card already sent", async () => {
  const app = await setup();
  // Day or night makes no difference: quiet hours are not what holds a silent one back.
  app.config.notify.quietStart = app.config.notify.quietEnd = 0;
  const record = await notify(app, { userId: "owner", title: "I9 读了 0 篇", urgency: "silent" });
  expect(sentIn("I9")).toHaveLength(0);
  expect((await listNotifications(app, "owner")).find((n) => n.id === record.id)).toMatchObject({ unread: false });
  const card = await notify(app, { userId: "owner", title: "I9 等你授权", urgency: "normal" });
  await notify(app, { userId: "owner", title: "I9 授权好了", urgency: "silent", replaces: card.id });
  expect(sentIn("I9").map((n) => n.title)).toEqual(["I9 等你授权", "I9 授权好了"]);
});
