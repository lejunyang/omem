import type { App } from "../../core/app.ts";
import { all, one, run, withinTx } from "../../core/db.ts";
import { personalSpaceId } from "../../core/users.ts";
import { can, spacesWith } from "../../kernel/identity/permissions.ts";
import { HttpError } from "../../core/util.ts";
import { createThread, reattachThread } from "../../kernel/agent/session/threads.ts";
import { listConversationProposals } from "./proposals.ts";

export type SetRow = { id: string; space: string; repo: string | null; conversationId: string | null };
export type MockConversationMessage = { role: "user" | "assistant"; text: string; at: string; runId?: string };
export type MockConversation = { conversationId: string | null; messages: MockConversationMessage[]; proposals: Awaited<ReturnType<typeof listConversationProposals>> };

/** 首次对话保存在集上，当前对话按集和用户查；fresh 后沿用重新绑定的通道键。 */
async function currentAssistConversation(app: App, user: string, set?: SetRow, id?: string) {
  const space = personalSpaceId(user);
  if (set) {
    const existing = await one<{ id: string }>(app.db, `select id from conversations where channel='mock-assist'
      and external_id=? and status='active' and space_id=? and user_id=? limit 1`, JSON.stringify([set.id, user]), space, user);
    if (existing) return existing.id;
    id = set.conversationId ?? undefined;
  }
  return id ? (await one<{ id: string }>(app.db, `select id from conversations where id=? and user_id=?
    and space_id=? and channel='mock-assist' and status='active'`, id, user, space))?.id : undefined;
}

// The set keeps its originating conversation; the per-user channel key selects the current one.
export async function assistConversation(app: App, user: string, set: SetRow | undefined, fresh: boolean) {
  const space = personalSpaceId(user);
  return withinTx(app.db, async () => {
    const key = set ? JSON.stringify([set.id, user]) : null;
    if (!fresh) {
      const existing = await currentAssistConversation(app, user, set);
      if (existing) return existing;
    }
    const thread = await createThread(app, { spaceId: space, userId: user, channel: "mock-assist", key, title: "Mock 助手" });
    if (key) await reattachThread(app, thread.id, "mock-assist", key);
    if (set && !set.conversationId)
      await run(app.db, "update mock_sets set conversation_id=? where id=? and conversation_id is null", thread.id, set.id);
    return thread.id;
  });
}

/** 只读当前用户的 Mock 对话；正文在 SQL 内截短，内部记录不占最近 50 条名额。 */
export async function readMockConversation(app: App, user: string, input: { setId?: string; conversationId?: string }): Promise<MockConversation> {
  const set = input.setId ? await one<SetRow>(app.db, `select id,space_id space,repo,conversation_id conversationId
    from mock_sets where id=? and status='active'`, input.setId) : undefined;
  if (input.setId && (!set || !await can(app, user, "space.read", set.space))) throw new HttpError(404, "Mock 集不存在");
  if (!await can(app, user, "space.read", personalSpaceId(user))) throw new HttpError(403, "没有对话空间的读权限");
  const conversationId = await currentAssistConversation(app, user, set, input.conversationId) ?? null;
  if (!conversationId) return { conversationId: null, messages: [], proposals: [] };
  const rows = await all<Omit<MockConversationMessage, "runId"> & { runId: string | null }>(app.db, `select role,
    substr(coalesce(json_extract(meta,'$.mockAssistText'),text),1,16000) text, created_at at, run_id runId
    from messages where conversation_id=? and role in ('user','assistant')
      and coalesce(json_extract(meta,'$.record'),0)=0 and coalesce(json_extract(meta,'$.progressOnly'),0)=0
      and json_type(meta,'$.wake') is null
      and (role='assistant' or json_extract(meta,'$.userId') is null or json_extract(meta,'$.userId')=?)
    order by created_at desc,rowid desc limit 50`, conversationId, user);
  return { conversationId, messages: rows.reverse().map(({ runId, ...message }) => ({ ...message, text: message.text.slice(0, 16000), ...(runId && { runId }) })),
    proposals: await listConversationProposals(app, conversationId, await spacesWith(app, user, "space.read"), input.setId) };
}
