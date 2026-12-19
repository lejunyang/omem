import { createHmac, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { App } from "../../core/app.ts";
import { one, openSqliteFile, run, sqliteExec, type Db } from "../../core/db.ts";
import { errorParts } from "../agent/ai/ai-errors.ts";
import { resumeAt } from "../agent/ai/ai-relay.ts";

const MIN = 60_000, DAY = 1440 * MIN;
type Row = { until_ms: number; lease: string };
export class DecisionCooling extends Error {
  readonly until: number;
  constructor(until: number) { super(`决策模型正在限流冷却，${new Date(until).toISOString()} 后可重试`); this.until = until; }
}

// Like the device-local vault, never copied into a peer snapshot. Open only on a confirmed
// refusal or when the device already has records; no credentials, provider strings or error text.
const handles = new WeakMap<App, Db>();
function state<T>(app: App, create: boolean, use: (db: Db) => T): T | undefined {
  let db = handles.get(app);
  if (!db) {
    const dir = join(app.home, "secrets"), path = join(dir, "decision-pauses.db");
    if (!create && !existsSync(path)) return;
    if (create) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "a", 0o600));
    }
    const opened = openSqliteFile(path, { timeout: 100 });
    try { sqliteExec(opened, "create table if not exists pauses (scope text primary key, until_ms integer not null, lease text not null)"); }
    catch (e) { opened.close(); throw e; }
    handles.set(app, db = opened);
    app.events.once("close", () => { handles.delete(app); opened.close(); });
  }
  return use(db);
}

/** Only actual provider responses, never a timeout, queue wait, local exception or inferred usage. */
function resumeTime(app: App, kind: string, response: Response, body: string, now: number): number | undefined {
  const status = response.status;
  if (response.redirected || status < 400 || status >= 500) return;
  const { code, message } = errorParts(body);
  const daily = (kind === "ark" && code === "ModelAccountTpdRateLimitExceeded") || (kind === "cloudflare" && code === "3036")
    || (kind === "openai" && status === 429 && /^(rate_limit_exceeded|tokens|requests)$/.test(code) && /\b(TPD|RPD)\b|per day/i.test(message));
  const quota = status === 402 || (kind === "openai" && /^(insufficient_quota|billing_hard_limit_reached)$/.test(code))
    || (kind === "ark" && /^(QuotaExceeded|AccountQuotaExceeded|SetLimitExceeded|AccountOverdueError|OperationDenied\.ServiceOverdue)$/.test(code));
  if (status !== 429 && !daily && !quota) return;
  const hint = response.headers.get("retry-after")?.trim() ?? "";
  const t = /^\d{1,9}$/.test(hint) ? now + Number(hint) * 1000
    : /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(hint) ? Date.parse(hint) : NaN;
  // Bounded upstream advice. Without a hint, our existing retry policy is a local estimate.
  return Number.isFinite(t) ? Math.max(now, Math.min(now + 7 * DAY, t))
    : daily ? resumeAt(app, "daily", now).getTime() : now + (quota ? DAY : MIN);
}

/** A rotated key, different host route or other model is a separate upstream identity. */
export function decisionPause(app: App, provider: string, kind: string, url: string, model: string, credential: string) {
  const scope = createHmac("sha256", credential).update(JSON.stringify([provider, kind, url, model])).digest("hex");
  let lease = "";
  return {
    check() {
      const row = state(app, false, db => one<Row>(db, "select until_ms from pauses where scope=?", scope));
      if (row && row.until_ms > Date.now()) throw new DecisionCooling(row.until_ms);
    },
    before(deadline: number) {
      state(app, false, db => {
        const old = one<Row>(db, "select until_ms,lease from pauses where scope=?", scope);
        if (!old) return;
        const now = Date.now(), until = Math.max(now + 1000, deadline);
        if (old.until_ms > now) throw new DecisionCooling(old.until_ms);
        // One expiring recovery lease across workers/restarts. Only its owner can release it.
        const id = randomUUID();
        if (!run(db, "update pauses set until_ms=?,lease=? where scope=? and until_ms=? and lease=?",
          until, id, scope, old.until_ms, old.lease).changes) throw new DecisionCooling(until);
        lease = id;
      });
    },
    refused(response: Response, body: string) {
      const now = Date.now(), until = resumeTime(app, kind, response, body, now);
      if (until === undefined) return;
      state(app, true, db => {
        run(db, "delete from pauses where until_ms<?", now - 7 * DAY);
        run(db, `insert into pauses(scope,until_ms,lease) values(?,?,'') on conflict(scope) do update
          set until_ms=excluded.until_ms,lease='' where pauses.lease<>'' or pauses.until_ms<excluded.until_ms`, scope, until);
      });
    },
    finish() {
      if (lease) state(app, false, db => run(db, "delete from pauses where scope=? and lease=?", scope, lease));
      lease = "";
    },
  };
}
