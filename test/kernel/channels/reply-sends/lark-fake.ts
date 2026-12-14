// A fake Feishu for comparing what a call site sends before and after it goes through the channel instance:
// every request each bot's client got, what was recorded as sent, the bot an @name was looked up as, and the
// whole target a reply carried when the message it replied to was gone (lark-send.ts postBesideGone).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { currentBot } from "../../../../src/adapters/channels/lark/bot-context.ts";
import { onLarkSent, setLarkBotClient, setMentionResolver, setReplyFallback } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";

export type Seen = {
  requests: { bot: string; op: string; args: unknown }[];
  receipts: unknown[];
  lookups: { bot: string; where: unknown }[];
  located: { bot: string; replyTo: string; to: unknown }[];
};

/** `gone`: message ids a reply to fails as recalled (230011). `bots`: the bots that have a client. */
export function fakeLark(options: { bots?: string[]; gone?: string[] } = {}) {
  const seen: Seen = { requests: [], receipts: [], lookups: [], located: [] };
  const gone = new Set(options.gone ?? []);
  let n = 0;
  const client = (bot: string) => ({ im: { message: {
    create: async (args: { data: { receive_id: string } }) => {
      seen.requests.push({ bot, op: "create", args });
      return { code: 0, data: { message_id: `om_sent_${++n}`, chat_id: args.data.receive_id } };
    },
    reply: async (args: { path: { message_id: string }; data: { reply_in_thread?: boolean } }) => {
      seen.requests.push({ bot, op: "reply", args });
      if (gone.has(args.path.message_id)) throw Object.assign(new Error("230011 message recalled"), { code: 230011 });
      return { code: 0, data: { message_id: `om_sent_${++n}`, chat_id: "oc_demo", ...(args.data.reply_in_thread ? { thread_id: `omt_new_${n}` } : {}) } };
    },
  } } });
  const bots = options.bots ?? ["main"];
  for (const bot of bots) setLarkBotClient(bot, client(bot) as never, `ou_${bot}_bot`, bot);
  onLarkSent((sent) => { seen.receipts.push(sent); });
  setMentionResolver(async (markdown, where) => {
    seen.lookups.push({ bot: currentBot(), where });
    return markdown.replaceAll("@小王", `<at id=${currentBot()}_wang></at>`);
  });
  setReplyFallback({ locate: (replyTo, to) => {
    seen.located.push({ bot: currentBot(), replyTo, to: { ...to } });
    return { chatId: "oc_fallback", topic: null, others: [] };
  } });
  return {
    seen,
    /** What was seen since the last call, run ids replaced so two runs compare. */
    take(runIds: string[] = []) {
      let text = JSON.stringify({ requests: seen.requests.splice(0), receipts: seen.receipts.splice(0), lookups: seen.lookups.splice(0), located: seen.located.splice(0) });
      for (const id of runIds) text = text.replaceAll(id, "RUN");
      return JSON.parse(text) as Seen;
    },
    stop() {
      for (const bot of bots) setLarkBotClient(bot, null);
      onLarkSent(null);
      setMentionResolver(null);
      setReplyFallback(null);
    },
  };
}

/**
 * Compare with what the code before the change produced, kept as a fixture next to the test. Written only
 * with UPDATE_REPLY_SEND_FIXTURES=1 (they were taken on the commit the change started from).
 */
export function matchesFixture(dir: string, name: string, value: unknown) {
  const file = join(dir, "fixtures", `${name}.json`);
  if (process.env.UPDATE_REPLY_SEND_FIXTURES === "1") {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  }
  if (!existsSync(file)) throw new Error(`没有夹具 ${name}：在改动前的代码上用 UPDATE_REPLY_SEND_FIXTURES=1 生成`);
  expect(value).toEqual(JSON.parse(readFileSync(file, "utf8")));
}
