import { seqSome } from "../../core/seq.ts";
import { allProfiles } from "../../core/config.ts";
import { HttpError } from "../../core/util.ts";
import { modelDisplayName } from "../agent/ai/ai-keys.ts";
import { backendLabel } from "../agent/ai/model-names.ts";
import { automaticNames } from "../agent/backends/backend-names.ts";
import { validateExecution, type Execution } from "../agent/execution.ts";
import type { PolicyScope } from "../agent/prompt/ai-policy.ts";
import type { App } from "../../core/app.ts";
import { conversationUserMessages } from "../identity/context-ownership.ts";
import { isOwner } from "../identity/permissions.ts";
import type { ToolContext } from "./context.ts";
import { runThread } from "./scope.ts";
import { ownerAskedThisTurn } from "./turn.ts";

/**
 * An AI the owner named in the conversation is used even where the AI rules leave it out, as `/agent` does
 * for the conversation itself (docs/v2/kernel/ai-models.md “本人点名”). The assistant says who named it
 * (`source: "user"`); the host checks that the owner's own recent words here carry the name.
 */
type Named = Pick<Execution, "profile" | "model">;
/** How far back a name still counts: “用 X 跑” and, some messages later, “再试一次”. */
const WORDS = 10, WITHIN_MS = 24 * 60 * 60_000;

const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const HAN = /\p{Script=Han}/u;
/** `name` stands in `text` by itself: not as part of a longer Latin word (codexes, mytraex). */
function has(text: string, name: string) {
  const n = name.trim().toLowerCase();
  if (n.length < 2) return false;
  for (let at = text.indexOf(n); at >= 0; at = text.indexOf(n, at + 1)) {
    if (HAN.test(n) || !/[a-z0-9]/.test(text[at - 1] ?? "") && !/[a-z0-9]/.test(text[at + n.length] ?? "")) return true;
  }
  return false;
}
/** Whose model it is says nothing about which one. */
const VENDORS = new Set(["gpt", "claude", "gemini", "openai", "model"]);

export async function saysAI(app: Pick<App, "config">, said: string, ai: Named) {
  const profile = allProfiles(app.config).find(p => p.id === ai.profile);
  const text = said.toLowerCase();
  if (profile && [...automaticNames(profile), backendLabel(profile.id)].some(n => has(text, n))) return true;
  if (!ai.model) return false;
  const names = [ai.model, await modelDisplayName(ai.model)];
  // “6.1 sol” for gpt-6.1-sol: the word that tells it apart is enough.
  return names.some(n => has(text, n) || words(n).some(w => /^[a-z]{3,}$/.test(w) && !VENDORS.has(w) && has(text, w)));
}

export async function namedByOwner(ctx: ToolContext, ai: Named & { source?: string } | undefined): Promise<boolean> {
  if (!ai || (ai.source ?? "user") !== "user" || !await isOwner(ctx.app, ctx.userId) || !await ownerAskedThisTurn(ctx)) return false;
  const conversation = await runThread(ctx);
  if (!conversation) return false;
  const at = Date.now();
  return seqSome((await conversationUserMessages(ctx.app, ctx.userId, conversation, { since: new Date(at - WITHIN_MS).toISOString(), before: new Date(at + 60_000).toISOString(), limit: 500 }))
    .slice(-WORDS), m => saysAI(ctx.app, m.text, ai));
}

/** `validateExecution` for a tool's `execution` argument. */
export async function toolExecution(ctx: ToolContext, ai: Execution | undefined, userId: string, scope: PolicyScope | undefined) {
  const named = await namedByOwner(ctx, ai);
  try {
    return await validateExecution(ctx.app, ai, userId, false, scope, named);
  } catch (e) {
    if (named || !await isOwner(ctx.app, userId) || !(e instanceof HttpError) || !e.message.startsWith("所选 AI 不符合规则")) throw e;
    throw new HttpError(e.status, `${e.message}。本人在这个会话里亲口点了这个后端或模型的名字才能越过：没点过就换一个，或者问本人`);
  }
}
