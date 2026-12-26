import type { App } from "../../../core/app.ts";
import { builtinProfiles, type AgentProfile } from "../../../core/config.ts";
import { one, run, withinTx } from "../../../core/db.ts";
import { localStamp } from "../../../core/util.ts";
import { notify, recurringOf } from "../../asks/notify.ts";
import { aiLine } from "../ai/model-names.ts";
import { accountTag } from "../sandbox/sandbox.ts";
import { sameModel } from "./models.ts";

const KEY = "agent_model_restrictions";
const BEIJING = "Asia/Shanghai";
const DAY = 24 * 60 * 60_000;
const CHINA_OFFSET = 8 * 60 * 60_000;

export const sourceOf = (p: AgentProfile) => p.source ?? builtinProfiles.find(b => b.id === p.id)?.source ?? p.id;
const targetOf = (p: AgentProfile) => JSON.stringify([sourceOf(p), p.model?.trim().toLowerCase()]);
const scopeOf = (p: AgentProfile) => accountTag(p) + targetOf(p);
const state = async (app: App): Promise<Record<string, string>> => JSON.parse((await one<{ value: string }>(app.db, "select value from kv where key = ?", KEY))?.value ?? "{}");

/** TraeX's model availability response, not a per-request safety refusal or a generic bad request. */
export function isTraeModelRestriction(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const data = (error as Error & { data?: unknown }).data;
  const detail = typeof data === "string" ? data : data && typeof data === "object" ? (data as { message?: unknown }).message : undefined;
  const text = typeof detail === "string" ? detail : error.message;
  return /access to this model has been temporarily restricted/i.test(text)
    && /8:00\s*AM\s+Beijing Time the following day/i.test(text)
    && /\(983\)/.test(text);
}

/** China Standard Time is UTC+08:00. Tomorrow at 08:00 CST is tomorrow at 00:00 UTC. */
export const traeRestrictionEnd = (at: number) => new Date(Math.floor((at + CHINA_OFFSET) / DAY) * DAY + DAY).toISOString();

export class ModelRestrictedError extends Error {
  readonly profile: Pick<AgentProfile, "id" | "model">;
  readonly target: string;
  readonly scope: string;
  readonly until: string;
  readonly canRetry: boolean;
  constructor(profile: AgentProfile, until: string, canRetry: boolean) {
    super(`TraeX 模型暂时受限（983），服务提示北京时间 ${localStamp(until, BEIJING, { short: true })} 恢复`);
    this.name = "ModelRestrictedError";
    this.profile = { id: profile.id, model: profile.model };
    this.target = targetOf(profile);
    this.scope = scopeOf(profile);
    this.until = until;
    this.canRetry = canRetry;
  }
}

export async function noteModelRestriction(app: App | undefined, p: AgentProfile, canRetry: boolean, at = Date.now()) {
  let until = traeRestrictionEnd(at);
  if (app?.db && p.model) await withinTx(app.db, async () => {
    const st = Object.fromEntries(Object.entries(await state(app)).filter(([, end]) => Date.parse(end) > at));
    const key = scopeOf(p);
    if (st[key]) until = st[key];
    else await run(app.db, "insert into kv(key, value) values(?, ?) on conflict(key) do update set value = excluded.value", KEY, JSON.stringify({ ...st, [key]: until }));
  });
  return new ModelRestrictedError(p, until, canRetry);
}

export async function modelRestriction(app: App, p: AgentProfile, at = Date.now()): Promise<ModelRestrictedError | null> {
  if (sourceOf(p) !== "traex" || !app.db || !p.model) return null;
  const until = (await state(app))[scopeOf(p)];
  return until && Date.parse(until) > at ? new ModelRestrictedError(p, until, true) : null;
}

/** Collect failures until the run can say what actually answered. Keep one private alert per window. */
export function modelRestrictionNotices(app: App, userId: string, runId?: string | null, enabled = true) {
  const seen = new Map<string, ModelRestrictedError>();
  return {
    note(error: unknown) {
      if (!(error instanceof ModelRestrictedError)) return false;
      seen.set(error.scope, error);
      return true;
    },
    blocks(p: AgentProfile) {
      return [...seen.values()].some(error => targetOf(p) === error.target || (!!p.model && !!error.profile.model && sameModel(p.model, error.profile.model)));
    },
    async finish(to?: Pick<AgentProfile, "id" | "model">) {
      if (!enabled) return;
      for (const [key, error] of seen) {
        const cause = JSON.stringify(["agent-model-restriction", key, error.until]);
        try {
          if (await recurringOf(app, cause, userId, 48)) continue;
          const model = await aiLine({ profile: error.profile.id, model: error.profile.model });
          const outcome = to ? `本次已改用 ${await aiLine({ profile: to.id, model: to.model })} 完成。` : "本次没有完成自动切换。";
          await notify(app, { userId, cause, title: `${model} 暂时受限（983）`, body: `服务提示北京时间 ${localStamp(error.until, BEIJING, { short: true })} 恢复。期间不再使用受限模型。${outcome}`, ...(runId ? { runId, link: `#/runs/${runId}` } : {}) });
        } catch (e) {
          console.warn("[omem] 模型受限提醒未能送达：", (e as Error).message);
        }
      }
      seen.clear();
    },
  };
}
