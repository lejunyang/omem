/**
 * Demo data for 账号 → 采集设置 (web/src/modules/members/components/mine), made up: what 小林 and the owner said about
 * their own Feishu, the chats Feishu would list for them, what was kept, what was filed into 示例商城 and what was not
 * kept. The listing is answered here instead of by lark-cli. scripts/doc-screens.ts calls it before the server starts.
 */
import { seqEach } from "../src/core/seq.ts";
import type { App } from "../src/core/app.ts";
import { run } from "../src/core/db.ts";
import { addMember, linkIdentity } from "../src/core/users.ts";
import { larkActing, setLarkCliForTests } from "../src/adapters/channels/lark/lark-cli.ts";
import { larkConfig } from "../src/adapters/channels/lark/module/config.ts";
import { moveSource } from "../src/context/sources/intake/archive.ts";
import { upsertSource } from "../src/context/sources/store.ts";
import { setKey } from "../src/kernel/agent/ai/ai-keys.ts";
import { noteChecks, type Check } from "../src/kernel/identity/capture/checks.ts";
import { chooseJudge } from "../src/kernel/identity/capture/judge-model.ts";
import { noteNotKept, saveCaptureRule, saveCaptureSetting } from "../src/kernel/identity/capture/rules.ts";
import { setChatCapture } from "../src/kernel/identity/connections/connections.ts";
import { scopesFor } from "../src/kernel/identity/features.ts";
import { storeConnection } from "../src/kernel/identity/vault.ts";

const ORIGIN = "https://tenant.larkoffice.com";
type Chat = { chat_id: string; name: string; chat_mode: string; external: boolean; muted?: boolean; p2p_target_type?: string; p2p_target_id?: string };
const group = (id: string, name: string, more: Partial<Chat> = {}): Chat => ({ chat_id: `oc_mine_${id}`, name, chat_mode: "group", external: false, ...more });
const one = (id: string, name: string, type = "user"): Chat => ({ chat_id: `oc_mine_${id}`, name, chat_mode: "p2p", external: false, p2p_target_type: type, p2p_target_id: `ou_mine_${id}` });
const CHATS: Chat[] = [
  group("refund", "退款改造讨论群"), one("wang", "小王"), group("duty", "售后值班群", { muted: true }), group("topic", "项目 A · 需求评审", { chat_mode: "topic" }),
  group("lunch", "周五聚餐接龙", { muted: true }), one("release", "发布系统通知", "app"), group("vendor", "物流服务商对接", { external: true }), one("li", "小李"),
  group("long", "【商家端】部分发货退款金额不对，订单详情页和售后单显示不一致，等产品和财务一起确认口径"), one("ticket", "需求系统助手", "app"),
  group("all", "技术部通知", { muted: true }), group("interview", "后端面试安排"), one("qing", "阿青"), group("retro", "项目 A 复盘"),
];

/** `member`: someone with the shop in reach, whose own Feishu is connected here. */
export async function seedMaterial(app: App, member: string) {
  larkConfig(app).appId ||= "cli_demo";
  larkConfig(app).capture.mode = "all";
  await linkIdentity(app, member, "lark", `ou_${member}`, { appId: larkConfig(app).appId });
  await storeConnection(app, { userId: member, provider: "lark", accountId: `on_${member}`, accountName: "小林", scopes: scopesFor("lark", ["messages", "messages-p2p", "docs", "calendar"]), accessToken: "at", refreshToken: "rt", expiresIn: 7200, refreshExpiresIn: 604800 });
  await setChatCapture(app, member, { group: true, p2p: true });
  await addMember(app, "shop", member, "editor");
  setLarkCliForTests(async (args) => {
    if (args.includes("+chat-list")) {
      const types = args[args.indexOf("--types") + 1].split(",");
      const mine = larkActing() ? CHATS : CHATS.toReversed();
      return { data: { chats: mine.filter((c) => types.includes(c.chat_mode === "p2p" ? "p2p" : "group") && !(args.includes("--exclude-muted") && c.muted)) } };
    }
    return args.includes("+node-get") ? { data: { node: { title: "项目 A 接口文档", obj_token: "objDemoApi", node_token: "DemoApi", obj_type: "docx", space_id: "kbdemo" } } } : {};
  });

  // Which model judges a rule written as a sentence: a made-up provider, by a tier of its own.
  app.config.ai.providers.push({ id: "demo-judge", name: "示例决策", kind: "openai", baseUrl: "https://api.example.com/v1", backends: [] });
  setKey(app.home, "demo-judge", "demo-key-not-a-secret");
  app.config.ai.decision = { ...app.config.ai.decision, tiers: { 采集筛选: { models: [{ provider: "demo-judge", model: "judge-1" }], agree: "all" } }, routes: { "capture-screen": ["采集筛选"] } };

  const day = 86400_000, ago = (days: number) => new Date(Date.now() - days * day).toISOString();
  // What the owner wrote for everyone: read on each one's own page, changed under 设置 → 采集.
  await saveCaptureRule(app, "owner", { name: "名字带“聚餐”“拼车”的群不采集", conditions: { all: [{ field: "kind", op: "in", value: ["group", "topic"] }, { field: "name", op: "contains", value: ["聚餐", "拼车"] }] }, collect: "skip" }, undefined, true);
  await saveCaptureRule(app, "owner", { name: "项目 A 的群都整理", conditions: { field: "name", op: "contains", value: "项目 A" }, collect: "ingest" }, undefined, true);
  await saveCaptureRule(app, "owner", { name: "工作时间以外的只保存", conditions: { field: "offHours", op: "is", value: true }, collect: "store", enabled: false }, undefined, true);
  for (const userId of [member, "owner"]) {
    const spaceId = userId === "owner" ? "personal" : `personal-${userId}`;
    const rules = [
      await saveCaptureRule(app, userId, { name: "值班群照常采集", conditions: { field: "name", op: "contains", value: ["值班", "告警"] }, collect: "ingest" }),
      await saveCaptureRule(app, userId, { name: "免打扰的都不采集", conditions: { field: "muted", op: "is", value: true }, collect: "skip" }),
      await saveCaptureRule(app, userId, { name: "面试和薪资只留给我", conditions: { any: [{ field: "name", op: "contains", value: ["面试", "薪资", "绩效"] }, { all: [{ field: "kind", op: "equals", value: "p2p" }, { field: "peer", op: "equals", value: "小李" }] }] }, scope: "private" }),
      await saveCaptureRule(app, userId, { name: "招聘和薪资的不采集", conditions: { all: [{ field: "kind", op: "in", value: ["group", "p2p"] }, { field: "about", op: "equals", value: "聊到招聘、面试和薪资的" }] }, collect: "skip" }),
      await saveCaptureRule(app, userId, { name: "说到体检的不采集", conditions: { field: "text", op: "contains", value: ["体检", "病假"] }, collect: "skip" }),
      await saveCaptureRule(app, userId, { name: "复盘文档可以共享", conditions: { all: [{ field: "kind", op: "equals", value: "doc" }, { field: "name", op: "contains", value: "复盘" }] }, scope: "shared", enabled: false }),
    ];
    await saveCaptureSetting(app, userId, "lark", { kind: "chat", target: "oc_mine_wang", name: "小王", scope: "private" });
    await saveCaptureSetting(app, userId, "lark", { kind: "chat", target: "oc_mine_vendor", name: "物流服务商对接", collect: "store", scope: "mine" });
    await saveCaptureSetting(app, userId, "lark", { kind: "chat", target: "oc_mine_old", name: "去年的大促群", collect: "skip" });
    await saveCaptureSetting(app, userId, "lark", { kind: "folder", target: "DemoFolder", name: "个人草稿", url: `${ORIGIN}/drive/folder/DemoFolder`, collect: "skip" });
    await saveCaptureSetting(app, userId, "lark", { kind: "wiki", target: "DemoWeekly", name: "我的周报", url: `${ORIGIN}/wiki/DemoWeekly`, collect: "store", scope: "mine" });

    const keep = async (kind: "chat" | "doc" | "event" | "meeting", uri: string, title: string, days: number, meta: object = {}, visibility = "space") => {
      const { id } = await upsertSource(app, { spaceId, kind, uri, title, text: `# ${title}\n\n演示内容。`, meta: { ...meta } });
      await run(app.db, "update sources set updated_at = ?, visibility = ? where id = ?", ago(days), visibility, id);
      return id;
    };
    const key = userId.replace(/\W/g, "");
    await keep("chat", "lark:oc_mine_refund", "退款改造讨论群", 0.05, { chatKind: "group" });
    await keep("chat", "lark:oc_mine_wang", "小王", 0.2, { chatKind: "p2p" }, "private");
    await keep("chat", "lark:oc_mine_long", CHATS.find((c) => c.chat_id === "oc_mine_long")!.name, 1, { chatKind: "group" });
    await keep("doc", `${ORIGIN}/docx/Demo${key}Plan`, "项目 A 灰度方案（草稿）", 1.5, { documentId: `plan_${key}` });
    await keep("doc", `${ORIGIN}/wiki/DemoWeekly${key}`, "我的周报 · 第 51 周", 3, { documentId: `weekly_${key}`, captureScope: "mine" });
    await keep("event", `lark:calendar:demo_${key}`, "日程：退款口径对齐会", 4);
    await keep("meeting", `lark:minutes:demo_${key}`, "妙记：项目 A 周会", 6);
    for (let i = 0; i < 32; i++) await keep("doc", `${ORIGIN}/docx/Demo${key}N${i}`, `客服话术整理 ${32 - i}`, 8 + i * 3, { documentId: `n_${key}_${i}` });
    const filed = [["退款口径说明", "讲退款口径，已经写完，团队都要用"], ["部分发货退款 · 接口约定", "接口约定，页面和后端都照它做"]] as const;
    await seqEach(filed, async ([title, reason], i) => moveSource(app, await keep("doc", `${ORIGIN}/docx/Demo${key}F${i}`, title, 5 + i, { documentId: `f_${key}_${i}` }), "shop", reason, "ai", undefined, undefined, userId === "owner" ? undefined : { member: userId }));

    const skipped = (rule: number | null, target: string, name: string, messageId?: string, kind: "chat" | "doc" | "event" = "chat") =>
      noteNotKept(app, userId, { channel: "lark", kind, target, name, messageId }, rule === null ? { by: "default" } : { by: "rule", rule: rules[rule].id, name: rules[rule].name });
    await skipped(1, "oc_mine_lunch", "周五聚餐接龙");
    await skipped(1, "oc_mine_all", "技术部通知");
    await skipped(4, "oc_mine_refund", "退款改造讨论群", "om_demo_1");
    await skipped(4, `${ORIGIN}/docx/DemoHealth`, "", undefined, "doc");
    await chooseJudge(app, userId, { chat: { id: "oc_mine_li", name: "小李", off: true } });
    const judged = (target: string, name: string, messageId: string, result: Check["result"], sure?: number) =>
      noteChecks(app, { userId, channel: "lark", kind: "chat", target, name, messageId }, [{ moment: "collect", by: `rule:${rules[3].id}`, label: rules[3].name, rule: rules[3].id, result, ...(sure === undefined ? {} : { sure }) }]);
    await judged("oc_mine_refund", "退款改造讨论群", "om_demo_2", "skip", 0.93);
    await judged("oc_mine_qing", "阿青", "om_demo_3", "out", 0.58);
    await judged("oc_mine_retro", "项目 A 复盘", "om_demo_4", "doubt", 0.62);
    await judged("oc_mine_long", CHATS.find((c) => c.chat_id === "oc_mine_long")!.name, "om_demo_5", "later");
    await noteNotKept(app, userId, { channel: "lark", kind: "chat", target: "oc_mine_old", name: "去年的大促群" }, { by: "setting" });
  }
}
