import type { App } from "../../core/app.ts";
import { one, run, withinTx } from "../../core/db.ts";
import { HttpError } from "../../core/util.ts";
import { decisionMakers, type Decision } from "../identity/decisions.ts";

export type AnswerPolicy = { decision: Decision; users: string[] };
export type AskAddress = { userId: string; decision?: Decision } | { userId?: string; decision: Decision };

/** Keep delivery and permission separate. An old card cannot acquire new approvers. */
export function addressAsk(app: App, input: AskAddress & { context?: Record<string, unknown> }) {
  const { decision, context } = input;
  if (context && "answerPolicy" in context) throw new HttpError(400, "提问的回答名单由宿主生成");
  if (!decision) {
    if (typeof input.userId !== "string" || !input.userId.trim()) throw new HttpError(400, "提问需要指定收件人或决定权");
    return { recipient: input.userId, context, others: [] };
  }
  const users = decisionMakers(app, decision);
  const recipient = input.userId ?? users[0];
  if (!recipient || !users.includes(recipient)) throw new HttpError(403, "当前收件人不能决定这项操作");
  return { recipient, context: { ...context, answerPolicy: { decision, users } }, others: users.filter(id => id !== recipient) };
}

/** Only secondary recipients need an index entry. The saved policy remains the source of authority. */
export function saveAddressedAsk(app: App, id: string, others: string[], insert: () => void) {
  if (!others.length) return insert();
  withinTx(app.db, () => {
    insert();
    for (const user of others) run(app.db, "insert into ask_other_recipients(user_id,ask_id) values(?,?)", user, id);
  });
}

function eligible(app: App, policy: AnswerPolicy, userId: string) {
  return policy.users.includes(userId) && decisionMakers(app, policy.decision).includes(userId);
}

type RecipientRow = { user_id: string; context: string | null };

export function addressedTo(app: App, row: RecipientRow, userId: string) {
  const policy = JSON.parse(row.context ?? "{}").answerPolicy as AnswerPolicy | undefined;
  if (policy && !("ownerId" in policy.decision)) return eligible(app, policy, userId);
  return row.user_id === userId || (!!policy && eligible(app, policy, userId));
}

export function askEventFor(app: App, id: string, userId: string) {
  const row = one<RecipientRow>(app.db, "select user_id,context from asks where id=?", id);
  return !!row && addressedTo(app, row, userId);
}

/**
 * Whose identity a held tool call would use (`held` stores it as `identityOwner`), and the context without it, so the
 * key never reaches the call that runs after approval. Asks saved before the key was renamed carry the old name; it is
 * read only here.
 */
export function identityOwnerOf(context: Record<string, unknown>): { ownerId: string | undefined; rest: Record<string, unknown> } {
  const { identityOwner, larkApprover, ...rest } = context;
  return { ownerId: (identityOwner ?? larkApprover) as string | undefined, rest };
}

export function requireAnswerer(app: App, context: Record<string, unknown>, userId: string) {
  const owner = identityOwnerOf(context).ownerId;
  // Only the member whose identity the call would use answers. An ask saved before policies has its list computed here.
  if (owner && userId !== owner) throw new HttpError(403, "只有这次使用飞书身份的成员能批准");
  const saved = context.answerPolicy as AnswerPolicy | undefined;
  const policy: AnswerPolicy | undefined = saved ?? (owner ? { decision: { action: "identity.use", ownerId: owner }, users: [owner] } : undefined);
  if (policy && !eligible(app, policy, userId)) throw new HttpError(403, "你不在这次提问的名单里，或授权已经失效");
}
