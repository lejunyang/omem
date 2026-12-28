import type { App } from "../../../core/app.ts";
import { all, one } from "../../../core/db.ts";
import { findSpace } from "../../../core/spaces.ts";
import { userName } from "../../../core/users.ts";
import { getRun, runUser } from "../../../kernel/agent/run/runs.ts";
import { getAsk } from "../../../kernel/asks/asks.ts";
import { canAccessRun } from "../../../kernel/identity/permissions.ts";
import { requireHostAccount } from "../../../kernel/identity/space-jobs.ts";
import { decisions, installLabel } from "./approvals.ts";
import { poolInventory } from "./install.ts";
import { providers } from "./providers.ts";
import { waitingForEnvironment } from "./wait.ts";

export async function environmentOverview(app: App, actor: string) {
  await requireHostAccount(app, actor);
  const waiting = [];
  const jobs = await all<{ id: string }>(app.db, `select id from runs where kind in ('code','review','coding-check')
    and status in ('queued','running') order by created_at desc`);
  for (const row of jobs) {
    const current = await getRun(app, row.id);
    const wait = waitingForEnvironment(current);
    if (!wait || wait.requestedAt) continue;
    const id = current.kind === "code" ? row.id : String(current.input.codeRunId);
    if (!await canAccessRun(app, actor, id, "code.review.view")) continue;
    const person = await userName(app, await runUser(app, id));
    const space = (await findSpace(app, wait.space))?.name ?? wait.space;
    const ask = wait.approval ? await getAsk(app, wait.approval) : undefined;
    waiting.push({ id, space, person, title: (await getRun(app, id)).title, message: wait.message, since: wait.since, retryAt: wait.retryAt,
      ...(ask?.status === "pending" && ask.userId === actor && ask.handler === "coding-install" && { ask: ask.id }) });
  }
  const grants = [];
  for (const row of await decisions(app)) {
    grants.push({ id: row.ask, scope: row.scope, label: installLabel(row.intent), space: (await findSpace(app, row.space))?.name ?? row.space,
      person: await userName(app, row.person), at: row.at });
  }
  const cached = (await one<{ n: number }>(app.db, "select count(*) n from kv where key like 'coding.report.%'"))?.n ?? 0;
  return { ...await poolInventory(app), providers: providers(), cached, waiting, decisions: grants };
}
