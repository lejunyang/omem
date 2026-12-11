// Layer map and dependency-direction inventory (docs/v2/restructure.md §3, §9, §11).
// Every file under src/ belongs to one layer and one module. Imports that go against the layer order,
// or across modules inside loops / adapters, are counted per module pair and may only go down.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type Layer = "kernel" | "context" | "loops" | "adapters" | "app";
export type Place = { layer: Layer; module: string };
export type Edge = { from: string; to: string };
export type LayerInventory = { places: Record<string, string>; unmapped: string[]; pairs: Record<string, number>; examples: Record<string, Edge[]>; edges: number };
export type LayerBaseline = { pairs: Record<string, number> };

/**
 * Where today's files belong, until phase 2 moves them into src/<layer>/<module>/. Patterns are relative
 * to src/, space separated, `*` stays inside one path segment, a trailing `/` takes the whole directory.
 * The first rule that matches wins, so narrow rules come before a directory's catch-all.
 */
const RULES: [Layer, string, string][] = [
  // Assembly.
  ["app", "app", "cli.ts cli-*.ts main.ts setup.ts remote-client.ts remote-commands.ts migrate-v1.ts hooks.ts mcp-bridge.ts"],

  // src/agents: what is not the agent runtime, by file name.
  ["adapters", "backends/doubao", "agents/doubao.ts agents/doubao-*"],
  ["adapters", "channels/lark", "agents/board-lark-read.ts"],
  ["kernel", "tools", "agents/tools.ts agents/tool-* agents/mcp-server.ts"],
  ["kernel", "asks", "agents/asks.ts agents/ask-* agents/approval-ladder.ts agents/ui-blocks.ts agents/ui-pages.ts"],
  ["kernel", "proposals", "agents/proposals.ts"],
  ["kernel", "preview", "agents/previews.ts agents/preview-*"],
  ["context", "skills", "agents/agent-skills.ts agents/skill-* agents/personal-skills.ts agents/rule-packs.ts"],
  ["context", "profiles", "agents/profiles.ts agents/profile-jobs.ts"],
  ["context", "memory", "agents/dream-consolidate.ts agents/digest.ts"],
  ["context", "work", "agents/work-state.ts agents/work-state-job.ts agents/work-board.ts agents/work-device.ts agents/agent-work.ts agents/peer-work.ts"],
  ["loops", "coding", "agents/code.ts agents/code-* agents/review.ts agents/review-* agents/rereview.ts agents/pre-check.ts agents/repo-relink.ts agents/req-split.ts agents/worktree-index.ts agents/workspaces.ts agents/peer-code.ts agents/stage-results.ts agents/consult.ts"],
  ["loops", "chat", "agents/assistants.ts agents/front-* agents/commands.ts agents/pair-* agents/reply-* agents/quiet.ts agents/quiet-* agents/proactive.ts agents/awareness.ts agents/conversation-review.ts agents/say.ts agents/steer.ts agents/live-progress.ts agents/progress.ts agents/progress-* agents/owner-now.ts"],
  ["loops", "supervise", "agents/supervisor.ts agents/supervisor-* agents/long-tasks.ts agents/auto-follow.ts agents/heartbeat-* agents/brief.ts agents/weekly-report.ts agents/wakes.ts"],
  ["loops", "studies", "agents/study-brief.ts"],
  ["loops", "improve", "agents/replay.ts agents/replay-* agents/evolution.ts agents/evolution-* agents/improve.ts agents/outcome-review.ts agents/drift.ts agents/behavior-changes.ts agents/probe.ts agents/meeting-outcomes.ts agents/command-learning.ts"],
  ["kernel", "agent", "agents/"],

  // src/core: what is not kernel, then kernel by area.
  ["context", "items", "core/item-push.ts"],
  ["adapters", "channels/lark", "core/bot-context.ts"],
  ["kernel", "preview", "core/preview-forward.ts"],
  ["kernel", "db", "core/db.ts core/database.ts core/sql-* core/sql-dialect/ core/sql-driver/ core/sqlite-file.ts core/storage.ts core/storage-scan.ts core/stored-files.ts core/wal-*"],
  ["kernel", "identity", "core/users.ts core/spaces.ts core/space-* core/member-assist.ts core/shares.ts core/capture-space.ts"],
  ["kernel", "peers", "core/peers.ts core/peer-* core/pull.ts core/pull-* core/mesh.ts core/mesh-* core/federation.ts core/federation-*"],
  ["kernel", "runs", "core/scheduler.ts core/spawner.ts core/spawner-* core/run-* core/work-hours.ts core/work-hours-* core/holidays.ts core/handling.ts"],
  ["kernel", "asks", "core/notify.ts core/notify-* core/decision.ts core/decision-*"],
  ["kernel", "agent", "core/ai-*"],
  ["kernel", "base", "core/"],

  // src/server.
  ["kernel", "preview", "server/preview-*"],
  ["loops", "designs", "server/design-http.ts"],
  ["loops", "supervise", "server/long-tasks-http.ts"],
  ["kernel", "agent", "server/agent-accounts-http.ts"],
  ["adapters", "remote", "server/ide-*"],
  ["kernel", "http", "server/"],

  // src/auth and the plugin host.
  ["adapters", "channels/lark", "auth/lark.ts auth/lark-*"],
  ["kernel", "identity", "auth/"],
  ["kernel", "modules", "plugins/"],

  // src/channels: one adapter per platform; the rest are loops that happen to live there.
  ["adapters", "channels/lark", "channels/lark.ts channels/lark-*"],
  ["adapters", "channels/telegram", "channels/telegram.ts"],
  ["adapters", "channels/onebot", "channels/onebot.ts"],
  ["adapters", "backends/doubao", "channels/doubao-send.ts"],
  ["loops", "intake", "channels/listen.ts channels/listen-* channels/watch-trial.ts"],
  ["loops", "mentions", "channels/mention-*"],
  ["loops", "supervise", "channels/long-task-card.ts"],
  ["context", "items", "channels/item-notification.ts"],
  ["kernel", "asks", "channels/notify-* channels/owner-notification-knowledge.ts"],
  ["loops", "intake", "channels/meeting-answers.ts"],
  ["kernel", "channels", "channels/"],

  // Whole directories.
  ["context", "sources", "sources/"],
  ["context", "search", "search/"],
  ["context", "wiki", "wiki/"],
  ["context", "memory", "memory/"],
  ["context", "items", "items/"],
  ["context", "metrics", "data/"],
  ["context", "sources", "quality/"],
  ["loops", "flows", "flows/"],
  ["loops", "rules", "rules/"],
  ["loops", "situations", "situations/"],
  ["loops", "mentions", "mentions/"],
  ["loops", "studies", "studies/"],
  ["loops", "uidesign", "uidesign/"],
  ["loops", "insights", "insights/"],
  ["loops", "mocks", "mocks/"],
  ["loops", "designs", "designs/"],
  ["loops", "improve", "evals/"],
  ["loops", "learn", "learn/"],
  ["adapters", "web-search", "web/"],
  ["adapters", "remote", "remote/ browser/"],
];

const compiled = RULES.flatMap(([layer, module, patterns]) => patterns.split(/\s+/).filter(Boolean).map((p) => {
  const body = p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return { layer, module, re: new RegExp(`^src/${body}${p.endsWith("/") ? "" : "$"}`) };
}));

/** The layer and module of a file under src/, or null when nothing claims it. */
export function placeOf(file: string): Place | null {
  // The target layout names its own place.
  const m = /^src\/(kernel|context|loops)\/([^/]+)\//.exec(file) ?? /^src\/(adapters)\/([^/]+\/[^/]+)\//.exec(file);
  if (m) return { layer: m[1] as Layer, module: m[2] };
  if (file.startsWith("src/app/")) return { layer: "app", module: "app" };
  const r = compiled.find((c) => c.re.test(file));
  return r ? { layer: r.layer, module: r.module } : null;
}

const key = (p: Place) => `${p.layer}:${p.module}`;

/**
 * May `from` import `to`? kernel only itself; context the kernel and other context; a loop the kernel,
 * context and its own module; an adapter the kernel and its own module; the assembly anything.
 */
export function allowed(from: Place, to: Place) {
  if (from.layer === "app") return true;
  if (to.layer === "app") return false;
  if (from.layer === "kernel") return to.layer === "kernel";
  if (from.layer === "context") return to.layer === "kernel" || to.layer === "context";
  if (to.layer === "kernel") return true;
  if (from.layer === "loops" && to.layer === "context") return true;
  return from.layer === to.layer && from.module === to.module;
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)["'](\.{1,2}\/[^"']+)["']/gm;

/** Relative imports of a source text, resolved to repo paths. */
export function importsOf(file: string, text: string) {
  const out = new Set<string>();
  for (const m of text.matchAll(IMPORT)) out.add(posix.normalize(posix.join(posix.dirname(file), m[1])));
  return [...out];
}

export function collectLayers(root = process.cwd(), files?: string[]): LayerInventory {
  const all = (files ?? execFileSync("git", ["ls-files", "src"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\n"))
    .filter((f) => f.startsWith("src/") && f.endsWith(".ts") && !f.endsWith(".d.ts"));
  const known = new Set(all);
  const inv: LayerInventory = { places: {}, unmapped: [], pairs: {}, examples: {}, edges: 0 };
  const place = new Map<string, Place>();
  for (const f of all) {
    const p = placeOf(f);
    if (p) { place.set(f, p); inv.places[f] = key(p); } else inv.unmapped.push(f);
  }
  for (const f of all) {
    const from = place.get(f);
    if (!from) continue;
    let text: string;
    try { text = readFileSync(join(root, f), "utf8"); } catch { continue; }
    for (const target of importsOf(f, text)) {
      const to = known.has(target) ? place.get(target) : undefined;
      if (!to) continue;
      inv.edges++;
      if (allowed(from, to)) continue;
      const k = `${key(from)}>${key(to)}`;
      inv.pairs[k] = (inv.pairs[k] ?? 0) + 1;
      (inv.examples[k] ??= []).push({ from: f, to: target });
    }
  }
  inv.unmapped.sort();
  return inv;
}

const sorted = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
export const createLayerBaseline = (inv: LayerInventory): LayerBaseline => ({ pairs: sorted(inv.pairs) });

export function compareLayers(inv: LayerInventory, baseline: LayerBaseline) {
  const errors: string[] = [], decreases: string[] = [];
  for (const f of inv.unmapped) errors.push(`${f} 没有归到任何一层：放进 src/<kernel|context|loops|adapters>/<模块>/，或在 scripts/structure-layers.ts 的 RULES 里给它定层`);
  for (const [k, n] of Object.entries(inv.pairs)) {
    const was = baseline.pairs[k] ?? 0;
    if (n <= was) continue;
    const [from, to] = k.split(">");
    const sample = inv.examples[k].slice(-3).map((e) => `${e.from} → ${e.to}`).join("；");
    errors.push(`${from} 引入 ${to} 的地方从 ${was} 处变成 ${n} 处：下层不引入上层，环节之间、适配之间不直接引入（docs/v2/restructure.md 第 3 节）。例如 ${sample}`);
  }
  for (const [k, was] of Object.entries(baseline.pairs)) {
    const n = inv.pairs[k] ?? 0;
    if (n < was) decreases.push(`${k} 从 ${was} 处降到 ${n} 处，可以更新基线（node scripts/structure-layers.ts --update-baseline）`);
  }
  return { errors, decreases };
}

export function renderLayers(inv: LayerInventory) {
  const layers: Layer[] = ["kernel", "context", "loops", "adapters", "app"];
  const modules = new Map<string, number>();
  for (const k of Object.values(inv.places)) modules.set(k, (modules.get(k) ?? 0) + 1);
  const matrix = new Map<string, number>();
  for (const [k, n] of Object.entries(inv.pairs)) {
    const [a, b] = k.split(">").map((s) => s.split(":")[0]);
    matrix.set(`${a}>${b}`, (matrix.get(`${a}>${b}`) ?? 0) + n);
  }
  const total = Object.values(inv.pairs).reduce((a, b) => a + b, 0);
  const lines = [`文件 ${Object.keys(inv.places).length}，仓库内引入 ${inv.edges} 处，其中逆向或跨模块 ${total} 处（${Object.keys(inv.pairs).length} 对模块）`, "", "| 从 \\ 到 | " + layers.join(" | ") + " |", "| --- |" + layers.map(() => " --- |").join("")];
  for (const a of layers.slice(0, 4)) lines.push(`| ${a} | ` + layers.map((b) => matrix.get(`${a}>${b}`) ?? (allowed({ layer: a, module: "x" }, { layer: b, module: "x" }) ? "·" : 0)).join(" | ") + " |");
  lines.push("", "| 层 | 模块 | 文件 |", "| --- | --- | --- |");
  for (const [k, n] of [...modules].sort((x, y) => layers.indexOf(x[0].split(":")[0] as Layer) - layers.indexOf(y[0].split(":")[0] as Layer) || y[1] - x[1])) lines.push(`| ${k.split(":")[0]} | ${k.split(":")[1]} | ${n} |`);
  lines.push("", "| 模块对 | 处 |", "| --- | --- |");
  for (const [k, n] of Object.entries(inv.pairs).sort((a, b) => b[1] - a[1]).slice(0, 30)) lines.push(`| ${k.replace(">", " → ")} | ${n} |`);
  return lines.join("\n");
}

const baselineFile = fileURLToPath(new URL("./structure-layers-baseline.json", import.meta.url));

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const inv = collectLayers();
  if (process.argv.includes("--update-baseline")) {
    writeFileSync(baselineFile, JSON.stringify(createLayerBaseline(inv), null, 2) + "\n");
    console.log(`基线已更新：${Object.keys(inv.pairs).length} 对模块`);
  } else if (process.argv.includes("--report")) console.log(renderLayers(inv));
  else {
    const { errors, decreases } = compareLayers(inv, JSON.parse(readFileSync(baselineFile, "utf8")) as LayerBaseline);
    for (const d of decreases) console.log(d);
    for (const e of errors) console.error(e);
    process.exitCode = errors.length ? 1 : 0;
  }
}
