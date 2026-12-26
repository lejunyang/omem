import { seqMap } from "../../../core/seq.ts";
import type { App } from "../../../core/app.ts";
import { findUser, updateUser } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { arkDecisionUrl, baseOf, decisionChoices, decisionStatus, type DecisionChoice } from "../../agent/ai/ai-keys.ts";
import { decisionReady } from "../../asks/decision.ts";
import { audit } from "../permissions.ts";

/**
 * Which model judges the one-sentence rules, and where what it reads goes (docs/v2/context/capture-privacy.md 3.3).
 * The owner says for the installation (`config.materials.judge`), each person within that for their own, and which of
 * their chats no model reads. Nothing here asks a model.
 */
export const TASK = "capture-screen";
const LOCAL: DecisionChoice = { provider: "startlux", model: "" };

declare module "../../../core/users.ts" {
  /** `use`: an option's key, left out to go with the installation. `off`: the chats no model reads, id to name. */
  interface UserSettings { captureJudge?: { use?: string; off?: Record<string, string> } }
}

/** `pick`: this one and no other; left out, whichever the settings name for it. `goes`: where the content is sent, in words. */
export type Judge = { key: string; label: string; goes: string[]; ready: boolean; pick?: DecisionChoice };
export const FOLLOW = "follow";
const keyOf = (c: DecisionChoice) => (c.provider === LOCAL.provider ? "local" : `${c.provider}/${c.model}`);

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]|.*\.localhost)$/;
const place = (url: string) => { const u = new URL(url); return LOOPBACK.test(u.hostname) ? "这台机器上，不发出去" : u.host; };
async function goesTo(app: App, c: DecisionChoice): Promise<string> {
  if (c.provider === LOCAL.provider) return "本机模型（这台机器上，不发出去）";
  const p = app.config.ai.providers.find((x) => x.id === c.provider), url = p && (p.kind === "ark" ? arkDecisionUrl(p) : baseOf(p));
  return `${(await decisionStatus(app.config, c, app.home, true)).detail}${url ? `（${place(url)}）` : ""}`;
}

/** Every decision model the settings name: the ones asked in order, and those of the tiers. */
async function named(app: App): Promise<DecisionChoice[]> {
  const { tiers = {} } = app.config.ai.decision;
  const all = [...decisionChoices(app.config), ...Object.values(tiers).flatMap((t) => [...t.models, ...t.shadow ?? []])];
  return [...new Map(await seqMap(all, async (c) => { const { provider, model } = await decisionStatus(app.config, c, app.home, true); return [keyOf({ provider, model }), { provider, model }]; })).values()];
}
/** What may be asked when nothing is picked: the tiers its task goes by, else each of the list. */
function followed(app: App, task: string): DecisionChoice[] {
  const { tiers = {}, routes } = app.config.ai.decision, route = routes?.[task];
  return route ? route.flatMap((name) => [...tiers[name].models, ...tiers[name].shadow ?? []]) : decisionChoices(app.config);
}

const one = async (app: App, pick: DecisionChoice): Promise<Judge> => {
  const s = await decisionStatus(app.config, pick, app.home, true);
  return { key: keyOf(pick), label: pick.provider === LOCAL.provider ? "只用本机模型" : s.detail, goes: [await goesTo(app, pick)], ready: s.ready, pick };
};
/** Everything the owner can choose from, for the one-sentence rules or another task that is judged. */
export async function judges(app: App, task = TASK): Promise<Judge[]> {
  const goes = [...new Set(await seqMap(followed(app, task), (c) => goesTo(app, c)))];
  return [{ key: FOLLOW, label: "跟随 omem 的决策模型", goes, ready: await decisionReady(app, task) }, ...await seqMap((await named(app)).filter((c) => c.provider !== LOCAL.provider), (c) => one(app, c)), await one(app, LOCAL)];
}
/** What the owner leaves to everyone, his own choice first. The one on this machine is always within it. */
export async function allowed(app: App): Promise<Judge[]> {
  const { use, ...pick } = app.config.materials.judge, all = await judges(app);
  return use === "follow" ? all : use === "local" ? all.slice(-1) : [await one(app, pick), ...all.slice(-1)];
}

const choiceOf = async (app: App, userId: string) => (await findUser(app, userId))?.settings.captureJudge ?? {};
/** Which one judges for this person now: theirs while the owner still allows it. */
export async function judgeOf(app: App, userId: string): Promise<Judge> {
  const all = await allowed(app), { use } = await choiceOf(app, userId);
  return all.find((j) => j.key === use) ?? all[0];
}
/** The chats of theirs no model reads: only what their fixed conditions say holds there. */
export const unjudged = async (app: App, userId: string): Promise<Record<string, string>> => (await choiceOf(app, userId)).off ?? {};

/** For their page: which, where it goes, and what else there is. */
export const judgeView = async (app: App, userId: string) => {
  const plain = ({ pick: _, ...j }: Judge) => j;
  return { now: plain(await judgeOf(app, userId)), options: (await allowed(app)).map(plain), chosen: (await choiceOf(app, userId)).use ?? null, off: await unjudged(app, userId) };
};
/** `use` null: with the installation again. `chat`: one chat, whether a model may read it. */
export async function chooseJudge(app: App, userId: string, patch: { use?: string | null; chat?: { id: string; name: string; off: boolean } }) {
  const { use: was, off = {} } = await choiceOf(app, userId), { chat } = patch;
  const use = patch.use === undefined ? was : patch.use ?? undefined;
  if (patch.use && !(await allowed(app)).some((j) => j.key === patch.use)) throw new HttpError(400, "这个模型现在选不了：omem 的主人没有开放它，或它已经不在设置里");
  const { [chat?.id ?? ""]: _, ...rest } = off, next = !chat ? off : chat.off ? { ...rest, [chat.id]: chat.name } : rest;
  await updateUser(app, userId, { settings: { captureJudge: { ...(use ? { use } : {}), ...(Object.keys(next).length ? { off: next } : {}) } } });
  await audit(app, userId, "capture.judge", chat ? `lark:${chat.id}` : userId, chat ? { off: chat.off } : { from: was ?? null, to: use ?? null });
}
