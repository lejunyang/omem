import type { App } from "../../../../core/app.ts";
import type { CapturePolicy } from "../../../../core/config.ts";
import { one, run } from "../../../../core/db.ts";
import { findUser } from "../../../../core/users.ts";
import { HttpError, now } from "../../../../core/util.ts";
import { createAsk, registerAskAction } from "../../../../kernel/asks/asks.ts";
import { setChatCapture } from "../../../../kernel/identity/connections/connections.ts";
import { audit } from "../../../../kernel/identity/permissions.ts";
import { kindPoliciesOf, type KindPolicies } from "./chats.ts";

/**
 * Members' capture digested every chat it read until it took the same policies as the owner's
 * (docs/v2/context/capture-privacy.md §3.5). Whoever had chats on at that moment is told once, in their
 * private chat with the bot, with a button back to digesting everything.
 */
const TOLD = "lark_capture_policies_told";
const HANDLER = "lark-capture-policies";
const EVERYTHING = { group: "ingest", topic: "ingest", muted: "ingest", bot: "ingest" } as const satisfies Partial<KindPolicies>;

const KINDS: { kind: keyof KindPolicies; label: string; of: string[] }[] = [
  { kind: "group", label: "普通群", of: ["group"] },
  { kind: "topic", label: "话题群", of: ["group"] },
  { kind: "p2p", label: "和同事的单聊", of: ["p2p"] },
  { kind: "bot", label: "机器人发来的通知", of: ["p2p"] },
  { kind: "muted", label: "你设了免打扰的会话", of: ["group", "p2p"] },
];
const WHAT: Record<CapturePolicy, string> = {
  ingest: "保存并整理", involved: "保存；你说过话、被 @，或你参与的话题有新消息时才整理", store: "只保存，能搜到，不整理", skip: "不采集",
};

/** `people`: the members whose chats are captured now, and which (group, p2p). Later passes tell nobody. */
export async function tellPolicyChange(app: App, people: { userId: string; types: string[] }[]) {
  if (await one(app.db, "select 1 from kv where key = ?", TOLD)) return;
  await run(app.db, "insert into kv(key, value) values(?, ?)", TOLD, now());
  for (const { userId, types } of people) {
    const policies = await kindPoliciesOf(app, userId);
    const lines = KINDS.filter((k) => k.of.some((t) => types.includes(t))).map((k) => `- ${k.label}：${WHAT[policies[k.kind]]}`);
    if (types.includes("p2p")) lines.push("- 你和 omem 机器人的对话：不采集");
    await createAsk(app, {
      runId: null, userId,
      question: [
        `飞书采集的口径换了。你打开了${types.map((t) => (t === "group" ? "群聊" : "单聊")).join("和")}采集，以前读到的会话每一批都整理，现在按会话类型处理：`,
        lines.join("\n"),
        "已经存下的不变。想按类型单独改，到 omem 的账号页，在“采集设置”的“采集哪些内容”里选。",
      ].join("\n\n"),
      options: [{ label: "按新的来" }, { label: "改回都整理" }], allowText: false,
      context: { handler: HANDLER },
    });
  }
}

registerAskAction(HANDLER, async (app, ask) => {
  if (ask.answeredBy !== ask.userId) throw new HttpError(403, "只有本人能改自己的采集");
  if (ask.choice !== 1) return "按会话类型处理。要改随时到账号页。";
  await setChatCapture(app, ask.userId, { policies: { ...(await findUser(app, ask.userId))?.settings.larkCapture?.policies, ...EVERYTHING } });
  await audit(app, ask.userId, "connection.capture", ask.userId, { policies: EVERYTHING });
  return "已改回：读到的会话都整理，和 omem 机器人的对话除外。要再改到账号页。";
});
