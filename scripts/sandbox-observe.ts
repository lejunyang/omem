/** Optional, read-only coverage report. Never part of the upgrade gate. No plugin or Agent runs. */
import { join } from "node:path";
import { parseArgs } from "node:util";
import { all, openSqliteFile, type Db } from "../src/core/db.ts";
import { readConfigDocument } from "../src/core/config.ts";
import { omemHome } from "../src/core/home.ts";
import { moduleList } from "../src/app/module-list.ts";
import { runKinds } from "../src/kernel/agent/run/run-kinds.ts";
import { agentProfileSchema } from "../src/kernel/config/agent.ts";
import { databaseSchema, databaseSelection, type DatabaseConfig } from "../src/kernel/db/sql-driver/config.ts";

const kinds = new Set<string>([...runKinds, ...moduleList.flatMap(m => Object.keys(m.runKinds ?? {}))]);
const kindOf = (name: unknown) => typeof name === "string" && kinds.has(name) ? name : "unknown";
type Scope = "own" | "account" | "remote" | "host";
type Selection = { kind: string; backend: string; access: string; scope: Scope; excluded?: boolean; degraded?: boolean };
type Run = { id: string; kind: string; status: string };
type Event = { run_id: string; type: "status" | "session"; data: string };

function selection(event: Record<string, unknown>, runKind: string): Selection | undefined {
  if ("sandboxPlan" in event) {
    const p = event.sandboxPlan as Record<string, unknown> | null;
    if (!p || typeof p.readOnly !== "boolean" || typeof p.scope !== "string" || !["own", "account", "host", "remote"].includes(p.scope)) return;
    const backend = agentProfileSchema.shape.transport.safeParse(p.backend);
    if (backend.success) return { kind: kindOf(p.kind), backend: backend.data, access: p.readOnly ? "ro" : "rw",
      scope: p.scope as Scope, excluded: p.scope === "host" && p.reason === "excluded", degraded: p.degraded === true || p.reason === "unavailable" };
    return;
  }
  // Older releases only printed these status notes. Never infer the actual subtask,
  // a successful launch, or a backend from them. Never print a path or a raw kind.
  const t = event.text;
  // The query already selected status events. Older judges omit the redundant type in data.
  if ((event.type !== undefined && event.type !== "status") || typeof t !== "string") return;
  const prior = { kind: kindOf(runKind), backend: "legacy", access: "unknown" };
  if (/^HOME (?:里写的东西本轮结束即丢。|的修改保存在本身份层。|只读：)/.test(t) && t.includes("在 omem 沙箱里。可写："))
    return { ...prior, scope: "own" };
  if (/^(本轮未列入本人沙箱的运行类型|按运行类型排除本人沙箱)：/.test(t)) return { ...prior, scope: "host", excluded: true };
  if (t.startsWith("这台机器不能隔离本次运行：")) return { ...prior, scope: "host", degraded: true };
  if (t === "云端或其他设备上的运行不在这台的沙箱里") return { ...prior, scope: "remote" };
}

const counts = () => ({ runs: 0, own: 0, host: 0, excluded: 0, account: 0, remote: 0, mixed: 0, unknown: 0, degraded: 0, done: 0, failed: 0 });
type Row = ReturnType<typeof counts> & Pick<Selection, "kind" | "backend" | "access">;
function add(row: ReturnType<typeof counts>, plans: Selection[], run: Run, minimal = false) {
  row.runs++;
  const scopes = new Set(plans.map(s => s.scope));
  if (!scopes.size) row.unknown++;
  else if (scopes.size > 1) row.mixed++;
  else row[plans[0].scope]++;
  if (plans.some(p => p.excluded)) row.excluded++;
  if (minimal || plans.some(p => p.degraded)) row.degraded++;
  if (run.status === "done") row.done++;
  if (run.status === "failed") row.failed++;
}

const maxRuns = 5000, batch = 64, eventLimit = 2048;
export async function observeSandbox(db: Db, days = 7) {
  if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error("请指定 1 到 30 天。");
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const runs = await all<Run>(db, `select r.id,r.kind,r.status from runs r join users u on u.id=r.user_id
    where u.role='owner' and r.created_at>=? and r.profile_id is not null
    order by r.created_at desc,r.id desc limit ?`, since, maxRuns + 1);
  const limited = runs.length > maxRuns;
  if (limited) runs.pop();
  const total = counts(), rows = new Map<string, Row>();
  let legacy = 0, truncated = 0;
  for (let i = 0; i < runs.length; i += batch) {
    const part = runs.slice(i, i + batch);
    const events = await all<Event>(db, `select run_id,type,data from run_events where run_id in (` + part.map(() => "?").join(",") + `)
      and ((type in ('status','session') and data like '%"sandboxPlan"%')
        or (type='status' and (data like '%"sandboxRecovery"%' or data like '%在 omem 沙箱里。可写：%'
        or data like '%本人沙箱的运行类型%' or data like '%按运行类型排除本人沙箱%' or data like '%这台机器不能隔离本次运行%'
        or data like '%云端或其他设备上的运行不在这台的沙箱里%'))) limit ?`, ...part.map(r => r.id), eventLimit + 1);
    const byRun = new Map<string, Record<string, unknown>[]>();
    if (events.length > eventLimit) truncated += part.length; // incomplete attempts cannot attest to one scope
    else for (const e of events) {
      let data: unknown;
      try { data = JSON.parse(e.data); } catch { continue; }
      if (!data || typeof data !== "object") continue;
      const list = byRun.get(e.run_id) ?? [];
      const event = data as Record<string, unknown>;
      list.push(e.type === "session" ? { sandboxPlan: event.sandboxPlan } : event);
      byRun.set(e.run_id, list);
    }
    for (const r of part) {
      const seen = byRun.get(r.id) ?? [];
      const plans = seen.flatMap(e => selection(e, r.kind) ?? []);
      const minimal = seen.some(e => e.sandboxRecovery === "minimal");
      if (plans.some(p => p.backend === "legacy")) legacy++;
      add(total, plans, r, minimal);
      const groups = new Map<string, Selection[]>();
      for (const p of plans) {
        const key = [p.kind, p.backend, p.access].join("/");
        const group = groups.get(key) ?? [];
        group.push(p);
        groups.set(key, group);
      }
      if (!groups.size) groups.set(kindOf(r.kind) + "/unknown/unknown", []);
      for (const [key, group] of groups) {
        const [kind, backend, access] = key.split("/");
        const row = rows.get(key) ?? { kind, backend, access, ...counts() };
        add(row, group, r, minimal && groups.size === 1);
        rows.set(key, row);
      }
    }
  }
  return { days, limited, legacy, truncated, total, rows: [...rows.values()].sort((a, b) => b.runs - a.runs || a.kind.localeCompare(b.kind)) };
}

export function observationText(report: Awaited<ReturnType<typeof observeSandbox>>) {
  const { total: t, days, limited, legacy, truncated, rows } = report;
  const lines = [
    `近 ${days} 天内${limited ? "最近的 " : " "}${t.runs} 次有 Agent 档案的本人运行，按运行去重。完成 ${t.done} 次，失败 ${t.failed} 次，其他状态 ${t.runs - t.done - t.failed} 次。`,
    `本人沙箱 ${t.own}，宿主 ${t.host}，账号隔离 ${t.account}，远端 ${t.remote}，多种环境 ${t.mixed}，未知 ${t.unknown}。`,
    `其中类型排除 ${t.excluded}，发现降级 ${t.degraded}，含旧版提示 ${legacy}。`,
    ...(truncated ? [`状态过多，${truncated} 次运行按未知计。`] : []),
    "任务类型 / 后端 / 工作区    运行  本人沙箱  宿主  账号隔离  远端  多种环境  未知  降级",
    ...rows.map(r => [r.kind + "/" + r.backend + "/" + r.access, r.runs, r.own, r.host, r.account, r.remote, r.mixed, r.unknown, r.degraded].join("    ")),
    "同一次运行可进入多组。legacy 仅根据旧版提示归类。这里记录准备使用的环境，不能证明程序启动或业务成功。",
  ];
  return lines.join("\n");
}

async function openObservationDb(home: string, database: DatabaseConfig) {
  return database.backend === "sqlite" ? openSqliteFile(join(home, "omem.db"), { readOnly: true, timeout: 1000 })
    : database.backend === "postgres" ? await (await import("../src/kernel/db/sql-driver/open.ts")).openPostgresDb(home, { database }, { readOnly: true })
    : await (await import("../src/kernel/db/sql-driver/open.ts")).openMysqlDb(home, { database }, { readOnly: true });
}

const errors = {
  arguments: "参数无效。请检查 --home、--days 和 --json。",
  days: "--days 只接受 1 到 30 的整数",
  config: "无法读取沙箱观察所需的数据库配置，请检查数据目录和配置文件。",
  database: "无法以只读方式打开数据库，请检查连接和读取权限。",
  report: "无法读取运行记录或生成沙箱观察报告，请检查数据库版本和读取权限。",
};

/** Driver and parser errors can contain credentials, paths or pieces of the configuration. */
export async function observationCli(args: string[], open = openObservationDb) {
  let stage: keyof typeof errors = "arguments";
  try {
    const { values } = parseArgs({ args, options: { home: { type: "string" }, days: { type: "string" }, json: { type: "boolean" } } });
    stage = "days";
    const days = Number(values.days ?? 7);
    if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error(errors.days);
    stage = "config";
    const home = values.home ?? omemHome();
    const database = databaseSelection(databaseSchema.parse(readConfigDocument(home).database));
    stage = "database";
    const db = await open(home, database);
    try {
      stage = "report";
      const report = await observeSandbox(db, days);
      return { ok: true, text: values.json ? JSON.stringify(report) : observationText(report) };
    } finally { db.close(); }
  } catch {
    return { ok: false, text: args.includes("--json") ? JSON.stringify({ error: stage }) : errors[stage] };
  }
}

if (import.meta.main) {
  const result = await observationCli(process.argv.slice(2));
  if (result.ok) console.log(result.text);
  else {
    console.error(result.text);
    process.exitCode = 1;
  }
}
