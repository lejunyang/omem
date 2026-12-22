// Private run-result subscriptions, not installation rules. No model, external channel or delegated login.
import { z } from "zod";
import type { App } from "../../../core/app.ts";
import { one, run, withinTx } from "../../../core/db.ts";
import { HttpError, json, newId } from "../../../core/util.ts";
import { activeUser, findUser } from "../../../core/users.ts";
import { can, canReadRun } from "../../../kernel/identity/permissions.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { rulesEnabled } from "../module/activation.ts";

const kind = z.enum(["ask", "agent", "code"]);
export const personalRuleSchema = z.object({
  name: z.string().trim().min(1).max(80), event: z.enum(["run.failed", "run.done"]),
  kinds: z.array(kind).max(3).default([]), enabled: z.boolean().default(true),
}).strict();
type Config = z.output<typeof personalRuleSchema>;
type PersonalRule = Config & { id: string; lastAt?: number };
type Book = { rules: PersonalRule[]; seen: string[] };
const key = (actor: string) => "personal_run_rules:" + actor;
const read = (app: App, actor: string) => json<Book>(one<{ value: string }>(app.db, "select value from kv where key=?", key(actor))?.value, { rules: [], seen: [] });
function store(app: App, actor: string, book: Book) {
  run(app.db, "insert into kv(key,value) values(?,?) on conflict(key) do update set value=excluded.value", key(actor), JSON.stringify(book));
}
function allowed(app: App, actor: string) {
  const u = findUser(app, actor);
  return rulesEnabled() && activeUser(u) && u.kind === "person" && can(app, actor, "rules.own");
}
function requireOwn(app: App, actor: string) {
  if (!allowed(app, actor)) throw new HttpError(403, "尚未获准管理自己的提醒规则");
}
export function ownRules(app: App, actor: string) {
  requireOwn(app, actor);
  return read(app, actor).rules;
}
export function changeOwnRule(app: App, actor: string, id: string | undefined, value: unknown, remove = false) {
  requireOwn(app, actor);
  return withinTx(app.db, () => {
    const book = read(app, actor), i = book.rules.findIndex(r => r.id === id);
    if (id !== undefined && i < 0) throw new HttpError(404, "没有这条个人规则");
    if (remove) {
      if (i < 0) throw new HttpError(404, "没有这条个人规则");
      book.rules.splice(i, 1); store(app, actor, book); return { ok: true };
    }
    if (i < 0 && book.rules.length >= 32) throw new HttpError(400, "每人最多 32 条个人规则");
    const config = personalRuleSchema.parse(value);
    const r = { ...(i >= 0 ? book.rules[i] : {}), ...config, id: id ?? newId("pr") };
    if (i < 0) book.rules.push(r); else book.rules[i] = r;
    store(app, actor, book);
    return r;
  });
}
/** Called for real terminal run events only. Never touch run text, tool output or host credentials. */
export function personalRunEnded(app: App, runId: string, status: string) {
  if (!rulesEnabled() || (status !== "failed" && status !== "done")) return;
  const job = one<{ user_id: string; kind: Config["kinds"][number]; space_id: string | null }>(app.db,
    "select user_id,kind,space_id from runs where id=? and status=? and kind in ('ask','agent','code') and user_id is not null and (beneficiary_id is null or beneficiary_id=user_id) and (identity_id is null or identity_id=user_id)", runId, status);
  if (!job) return;
  const actor = job.user_id;
  // The usual path has no subscription. Never take a write lock for those runs.
  if (!one(app.db, "select 1 from kv where key=?", key(actor))) return;
  return withinTx(app.db, () => {
    const book = read(app, actor);
    if (!book.rules.length || book.seen.includes(runId) || !allowed(app, actor)
      || (job.space_id && !can(app, actor, "space.read", job.space_id)) || !canReadRun(app, actor, runId)) return;
    const now = Date.now();
    const hit = book.rules.filter(r => r.enabled && r.event === "run." + status && (!r.kinds.length || r.kinds.includes(job.kind)) && (!r.lastAt || now - r.lastAt >= 60_000));
    if (!hit.length) return;
    // The visible notification is also a durable dedup receipt after the small recent-id cache rotates.
    if (one(app.db, "select 1 from notifications where user_id=? and json_extract(context,'$.entity')='personal-rule-run' and json_extract(context,'$.runId')=? limit 1", actor, runId)) return;
    for (const r of hit) r.lastAt = now;
    book.seen = [...book.seen.slice(-63), runId]; store(app, actor, book);
    notify(app, { userId: actor, entity: "personal-rule-run", runId, urgency: "silent",
      title: status === "failed" ? "你的一次运行失败了" : "你的一次运行已完成",
      body: "命中你的规则：" + hit.map(r => r.name).join("、"), link: "#/runs/" + encodeURIComponent(runId),
    }, { push: false });
  });
}
