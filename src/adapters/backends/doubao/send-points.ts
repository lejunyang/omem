// 经豆包以本人身份发私聊的扩展点（docs/v2/restructure/channels.md 4.3 节第 6 条）。
// 发送本身在渠道模块里（飞书：adapters/channels/lark/messages/doubao-send.ts），豆包这边不引入渠道：
// 豆包自己的命令行 `omem doubao send-test` 经这里找到处理者。只有一个方法：本人给自己试发。
// 这里不提供“发给任意人”，发给别人只在渠道自己的流程里（有人找你、/ai），闸门和审计也在那里。
import type { App } from "../../../core/app.ts";
import { extensions } from "../../../kernel/modules/extension-points.ts";

/**
 * verified: Doubao's message is in the chat as written. unverified: Doubao said it sent, the chat could
 * not be read. mismatch: something else is there (or nothing although Doubao said it sent). failed: not sent.
 */
export type DoubaoOutcome = "verified" | "unverified" | "mismatch" | "failed";

export type DoubaoSent = {
  outcome: DoubaoOutcome;
  /** verified or unverified: count it as sent (told the owner either way). */
  ok: boolean;
  /** What Doubao answered: the fixed line OK / FAILED, a reply without it, or no reply (an error). */
  report: "ok" | "failed" | "unparsed" | "error";
  /** Why it is not a clean success, in a sentence for the owner. */
  problem?: string;
  /** Doubao's reply, cut short, kept for looking into a failure. */
  raw?: string;
  sessionId: string | null;
  appId: string;
  /** The message found in the chat (verified), or what was found instead (mismatch). */
  messageId: string | null;
  seen?: string;
  body: string;
};

/** 试发的结果：发送的结果加一行给本人看的说明。 */
export type DoubaoSelfTestResult = DoubaoSent & { line: string };

export type DoubaoSender = {
  channel: string;
  /** 本人给自己发一条测试私聊，再读回核对，写审计。只给本人自己发。 */
  selfTest(app: App): Promise<DoubaoSelfTestResult>;
};

declare module "../../../kernel/modules/extension-points.ts" {
  interface ExtensionPoints { doubaoSenders: DoubaoSender }
}

/** 开着的模块里登记的第一个处理者；渠道模块关着时没有。 */
export function doubaoSender(): DoubaoSender | null {
  return extensions("doubaoSenders")[0] ?? null;
}
