import { seqFilter, seqFlatMap, seqSome } from "../../../../core/seq.ts";
import type { App } from "../../../../core/app.ts";
import { all, one, run, withinTx } from "../../../../core/db.ts";
import { json } from "../../../../core/util.ts";
import { hostAccount } from "../../../../kernel/identity/space-jobs.ts";
import { extend } from "../../../../kernel/modules/extension-points.ts";
import type { ChannelMaterials } from "../../../../kernel/channels/material-points.ts";
import { toMessage, type ApiMessage } from "../bot/lark-bot-history.ts";
import { asLarkUser } from "../auth/lark-user.ts";
import { docRules } from "../docs/lark-doc-filter.ts";
import { importLarkDocument, readAs } from "../docs/import.ts";
import { larkCli } from "../lark-cli.ts";
import { entryAgain, ruleEvents } from "../lark-personal.ts";
import { getRow } from "../meetings/join.ts";
import { writeSource } from "../meetings/transcript.ts";
import { coveredAs, saidInFull } from "../messages/covered.ts";
import { dispatchLarkMessages } from "../messages/dispatch.ts";
import { pastBeside } from "../messages/lark-chat-roll.ts";
import { flattenReplies, groupForm, persistChatMessages, type LarkMessage, type ResourceRef } from "../messages/lark-messages.ts";
import { larkClient, larkOwnerOpenId } from "../messages/lark-send.ts";
import { chatCapture, knownChat, type ChatKind } from "../personal/chats.ts";
import { hear, judgeMessages } from "../personal/screen.ts";
import { LeftOut } from "../../../../kernel/identity/capture/rules.ts";
import { personalSpaceId } from "../../../../core/users.ts";

/** 插件处理过的副本，和插件恢复以后重新读 (kernel/channels/material-points.ts)。 */
const lark: ChannelMaterials = {
  channel: "lark",
  async mirror(app, from, to, covers, lines) {
    const at = new Map(covers.map((c) => [c.line, c])), only = lines && new Set(lines);
    await withinTx(app.db, async () => {
      const space = (await one<{ space_id: string }>(app.db, "select space_id from sources where id = ?", to))!.space_id;
      const raw = (resources: string) => seqSome(Object.values(json<Record<string, ResourceRef>>(resources, {})), async (f) => f.file && f.type !== "image" && !(f.sourceId && await one(app.db, "select 1 from sources where id = ? and space_id = ? and deleted_at is null", f.sourceId, space)));
      for (const r of await all<{ line: number; id: string; redactions: string | null; resources: string }>(app.db, `select l.line, l.message_id id, l.redactions, m.resources
      from lark_message_lines l join lark_messages m on m.message_id = l.message_id where l.source_id = ?`, from)) {
        if (only && !only.has(r.line)) continue;
        const c = at.get(r.line);
        const redactions = c ? await coveredAs(app, c.text) : from === to ? null : r.redactions ?? (await raw(r.resources) ? await coveredAs(app) : null);
        if (!(await run(app.db, "update lark_message_lines set line = ?, redactions = ? where source_id = ? and message_id = ?", r.line, redactions, to, r.id)).changes)
          await run(app.db, "insert into lark_message_lines(line, redactions, source_id, message_id) values(?,?,?,?)", r.line, redactions, to, r.id);
        // Covered where it was as it came: the row everyone shares follows once nobody has it so.
        if (c && from === to && !await saidInFull(app, r.id)) await run(app.db, "update lark_messages set content = ?, raw_content = null where message_id = ?", c.text, r.id);
      }
    });
  },
  covered: async (app, source) => (await all<{ id: string }>(app.db, "select message_id id from lark_message_lines where source_id = ? and redactions is not null order by line", source)).map((r) => r.id),
  async reread(app, what) {
    if (what.kind === "chat") return rereadChat(app, what);
    if (what.asThem && (what.kind === "event" || what.target.startsWith("lark:minutes:"))) {
      const userId = what.userId!, kind = what.kind === "event" ? "event" : "meeting";
      await readAs(app, userId, () => entryAgain(app, userId, what.spaceId, kind, what.target)).catch(unlessLeftOut);
      return { gone: [] };
    }
    if (what.kind === "meeting") {
      const row = await getRow(app, what.target.replace(/^lark:meeting:/, ""));
      if (row) await writeSource(app, row);
      return { gone: row ? [] : [what.target] };
    }
    // An event or minutes come with the next poll; a document is read as whoever it was read for.
    if (what.kind !== "doc" || !/^https?:/.test(what.target)) return { gone: [] };
    const userId = what.userId ?? (await hostAccount(app)).userId;
    try {
      await readAs(app, userId, async () => {
        const { skip, scope, judge } = await docRules(app, userId);
        await importLarkDocument(app, what.spaceId, what.target, { depth: 0, archive: true, force: true, skip, scope, judge });
      });
      return { gone: [] };
    } catch (e) {
      if (e instanceof LeftOut) return { gone: [] };
      if (/3380002|3380003|not ?found|deleted|已删除|不存在|没有权限|no permission|forbidden/i.test((e as Error).message)) return { gone: [what.target] };
      throw e;
    }
  },
  /** 只看这几条，前后文照样给模型；已经不在的（撤回、删掉的）不用再判。 */
  async judgeAgain(app, { userId, chat, messages }) {
    const spaceId = personalSpaceId(userId), does = await (await chatCapture(app, userId))(await knownChat(app, chat)), name = does.facts.name ?? chat;
    const here = await seqFlatMap(messages, async (id) => {
      const m = await one<{ type: string; content: string; at: number; sender: string; by: string | null; redactions: string | null }>(app.db, `select m.msg_type type, m.content, m.create_ms at, m.sender_name sender, m.sender_id "by", l.redactions from lark_messages m
        join lark_message_lines l on l.message_id = m.message_id join sources s on s.id = l.source_id where m.message_id = ? and s.space_id = ? and s.deleted_at is null limit 1`, id, spaceId);
      return m ? [{ message_id: id, msg_type: m.type, content: json<{ text?: string }>(m.redactions, {}).text ?? m.content, create_time: String(m.at), sender: { id: m.by ?? "", name: m.sender } }] : [];
    });
    const came = await judgeMessages(app, { userId, chatId: chat, name, does, space: () => spaceId }, here);
    return { out: here.map((m) => m.message_id).filter((id) => came.get(id) === "out") };
  },
  past: pastBeside,
};
const unlessLeftOut = (e: unknown) => { if (!(e instanceof LeftOut)) throw e; };
extend("lark", "channelMaterials", lark);

/** By their ids: the bot what it heard, else the person whose copy it is, with the bot for what they cannot. */
async function rereadChat(app: App, { userId, target: chatId, spaceId, messages: ids, unheard, asThem }: Parameters<ChannelMaterials["reread"]>[1]) {
  const host = (await hostAccount(app)).userId, found = new Map<string, LarkMessage>();
  if (asThem) for (let i = 0; i < ids.length; i += 50) {
    const read = () => larkCli(["im", "+messages-mget", "--message-ids", ids.slice(i, i + 50).join(","), "--no-reactions", "--as", "user", "--format", "json"]);
    const v = await (userId && userId !== host ? asLarkUser(app, userId, read) : read()).catch(() => null);
    for (const m of flattenReplies((v?.data?.messages ?? []) as LarkMessage[])) found.set(m.message_id, m);
  }
  for (const id of ids) if (!found.has(id)) {
    const r = await larkClient().request({ method: "GET", url: `/open-apis/im/v1/messages/${encodeURIComponent(id)}`, params: { user_id_type: "open_id" } }).catch(() => null) as { data?: { items?: ApiMessage[] } } | null;
    const m = r?.data?.items?.[0] && await toMessage(app, chatId, r.data.items[0]);
    if (m) found.set(id, m);
  }
  const messages = ids.flatMap((id) => found.get(id) ?? []);
  if (messages.length) {
    const name = (await one<{ title: string }>(app.db, "select title from sources where space_id = ? and uri = ?", spaceId, `lark:${chatId}`))?.title ?? (await knownChat(app, chatId)).name ?? chatId;
    const does = userId ? await (await chatCapture(app, userId))(await knownChat(app, chatId, name)) : null, owner = larkOwnerOpenId(app, "main") ?? undefined;
    const wanted = await seqFilter(messages, async (m) => !does || await does.may(m));
    const heard = await hear(app, { userId, chatId, name, does, space: () => spaceId, messages: wanted });
    const goes = does && { ...does, ...(heard.scope ? does.lean(heard.scope) : {}) };
    const r = await persistChatMessages(app, { chatId, spaceId, ...(await goes?.place() ?? {}), name, chat: await groupForm(app, chatId), messages: heard.messages, owner, scope: goes?.said, scopeBy: goes?.scopeBy, keeps: goes?.keeps, ...heard.store });
    await goes?.stored(r.id);
    // Someone else's goes where their own capture hands it: to the 关注 that read this group.
    if (unheard && userId && userId !== host) await dispatchLarkMessages(app, { route: "member", userId, chatId, name, messages: heard.messages, kind: (await groupForm(app, chatId)).mode === "p2p" ? "p2p" : "group", kept: heard.messages, listened: true });
    else if (unheard) {
      const form = await groupForm(app, chatId), alone = form.mode === "p2p";
      await dispatchLarkMessages(app, { route: "personal", userId: host, chatId, name, messages: heard.messages, owner, kind: alone ? form.kind as ChatKind : "group", ruleEvents: () => ruleEvents(app, { chatId, name, mode: alone ? "p2p" : "group" }, heard.messages, owner, false) });
    }
  }
  return { gone: ids.filter((id) => !found.has(id)) };
}
