import { seqMap } from "../../../../core/seq.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { App } from "../../../../core/app.ts";
import { one, run, tx } from "../../../../core/db.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { OWNER } from "../../../../core/users.ts";
import { HttpError, now, sha256 } from "../../../../core/util.ts";
import { addAnswer, deleteAnswer, isBuiltinAnswer, libraryAnswer, type AnswerKind } from "../../../agent/answer/files.ts";
import { checkPackOutlines, packAnswerFiles, packOutlineSets } from "./pack-files.ts";
import { listMcpServers, saveMcpServer } from "../../../agent/mcp-servers.ts";
import { listRules, saveRule } from "../../../../loops/rules/store.ts";
import { addFlowIfMissing, flowExists } from "../../../../loops/flows/definitions.ts";
import { extensions, type ExtensionPoints } from "../../extension-points.ts";
import type { LoadedPlugin } from "../registry.ts";

const secretName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_-]*$/);
export const pluginMcpSchema = z.object({
  description: z.string().default(""),
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).default([]),
  url: z.string().regex(/^https?:\/\//i).optional(),
  env: z.array(secretName).default([]),
  headers: z.array(secretName).default([]),
  readOnly: z.boolean().default(false),
}).strict().refine((s) => !!s.command !== !!s.url, "MCP 服务填 command 或 url，二选一")
  .refine((s) => s.url ? !s.env.length : !s.headers.length, "命令用 env，网址用 headers");

/** Reserved host state survives plugin removal and cannot be changed through plugin_query/put. */
async function imported(app: App, id: string, key: "rules" | "flows" | "answers" = "rules"): Promise<Record<string, string>> {
  const row = await one<{ data: string }>(app.db, "select data from plugin_records where id = ?", `${id}:owner:_setup:${key}`);
  return row ? JSON.parse(row.data) : {};
}
async function remember(app: App, p: LoadedPlugin, names: Record<string, string>, key: "rules" | "flows" | "answers" = "rules") {
  const at = now(), id = p.manifest.id;
  await run(app.db, `insert into plugin_records(id,plugin,user_id,space_id,collection,key,data,created_at,updated_at)
    values(?,?,?,'personal','_setup',?,?,?,?) on conflict(id) do update set data=excluded.data,updated_at=excluded.updated_at`,
    `${id}:owner:_setup:${key}`, id, OWNER, key, JSON.stringify(names), at, at);
}

/** Why a flow a plugin lists was not added here (shown with the plugin; tried again next time). */
const flowErrors = new Map<string, Record<string, string>>();
/**
 * The flows a scene pack brings (`flows/<id>.yaml`): each added once to the owner's flows, only when
 * there is none of that id (the owner's own, or one they changed, stays as it is), like the built-in
 * ones. A flow naming an object kind that is not there yet (its plugin off) is not added and is tried
 * again when a plugin is turned on; one the owner deleted later is not brought back.
 */
export async function seedFlows(app: App, p: LoadedPlugin) {
  if (!p.enabled || !p.manifest.flows.length) return;
  const done = await imported(app, p.manifest.id, "flows");
  const errors: Record<string, string> = {};
  for (const file of p.manifest.flows) {
    if (Object.hasOwn(done, file)) continue;
    try {
      // A stage handed to one of the pack's own agents names it as installed here (`<plugin id>-<name>`), like its rules do.
      const doc = YAML.parseDocument(readFileSync(join(p.dir, "flows", `${file}.yaml`), "utf8"));
      const stages = doc.get("stages");
      const count = stages && typeof stages === "object" && "items" in stages && Array.isArray(stages.items) ? stages.items.length : 0;
      for (let i = 0; i < count; i++) for (const path of [["stages", i, "by", "run", "agent"], ["stages", i, "by", "agent"]]) {
        const v = doc.getIn(path);
        if (typeof v === "string" && p.manifest.agents.includes(v)) doc.setIn(path, `${p.manifest.id}-${v}`);
      }
      done[file] = addFlowIfMissing(app, doc.toString(), file, `plugin ${p.manifest.id}`) ? "added" : "kept";
      await remember(app, p, done, "flows");
    } catch (e) {
      errors[file] = (e as Error).message;
      console.warn(`[omem] 插件 ${p.manifest.id} 的流程 ${file} 没有加入：${errors[file]}`);
    }
  }
  flowErrors.set(p.manifest.id, errors);
}

/** 没有写进知识库的回答方式和原因（插件详情里显示，下次再试）。 */
const answerErrors = new Map<string, Record<string, string>>();
/**
 * 场景包带来的 `answers/<种类>/<id>.md`：每份写进知识库一次，已有同名文件的保留原来的。记下写入内容的摘要，
 * 卸载时只拿掉没改过的；本人删掉的不再补回来。
 */
async function seedAnswers(app: App, p: LoadedPlugin) {
  const files = packAnswerFiles(p.dir);
  if (!files.length) return;
  const done = await imported(app, p.manifest.id, "answers");
  const errors: Record<string, string> = {};
  for (const f of files) {
    const key = `${f.kind}/${f.id}`;
    if (Object.hasOwn(done, key)) continue;
    try {
      done[key] = addAnswer(app, f.kind, f.id, f.raw, `plugin ${p.manifest.id}`) ? sha256(f.raw) : "kept";
      await remember(app, p, done, "answers");
    } catch (e) {
      errors[key] = (e as Error).message;
      console.warn(`[omem] 插件 ${p.manifest.id} 的回答方式 ${key} 没有加入：${errors[key]}`);
    }
  }
  answerErrors.set(p.manifest.id, errors);
}

/** 卸载场景包：它写进知识库、之后没改过的回答方式一起拿掉。 */
export async function removeSeededAnswers(app: App, plugin: string) {
  for (const [key, mark] of Object.entries(await imported(app, plugin, "answers"))) {
    const [kind, id] = key.split("/") as [AnswerKind, string];
    const raw = libraryAnswer(app, kind, id);
    if (raw !== null && sha256(raw) === mark) deleteAnswer(app, kind, id);
  }
  await run(app.db, "delete from plugin_records where id = ?", `${plugin}:owner:_setup:answers`);
}

async function broughtAnswers(app: App, p: LoadedPlugin) {
  const done = await imported(app, p.manifest.id, "answers");
  return packAnswerFiles(p.dir).map(({ kind, id }) => {
    const key = `${kind}/${id}`, mark = done[key], error = answerErrors.get(p.manifest.id)?.[key] ?? null;
    const status = error ? "failed" : !mark ? "pending" : mark === "kept" ? "kept" : libraryAnswer(app, kind, id) !== null ? "added" : "deleted";
    return { kind, id, status, builtin: isBuiltinAnswer(kind, id), error };
  });
}

type ParsedRule = ReturnType<ExtensionPoints["taskRuleSeeds"]["parse"]>;
/**
 * What of a rule may travel with a plugin. A script, where a rule forwards to and 完全访问 are the
 * owner's own choices on the rules page (rules/store.ts saveRule): a rule with a script or a forward
 * action does not travel, and 完全访问 is dropped. The conversation it posts to, the AI it names and a
 * space unknown here exist only where the rule was made and are dropped too; a scheduled rule that
 * replied into that conversation only tells the owner until they pick one.
 */
export async function portableRule(r: ParsedRule, spaceKnown: (id: string) => boolean | Promise<boolean>): Promise<ParsedRule> {
  const stop = r.actions.find((a) => a.type === "script" || a.type === "forward");
  if (stop) throw new HttpError(400, stop.type === "script" ? "带脚本的规则不随场景包走：脚本只能由本人在规则页保存" : "带转发的规则不随场景包走：转发到哪里要本人在规则页选");
  const keep = async (id?: string) => (id && await spaceKnown(id) ? id : undefined);
  const scheduled = r.trigger.event === "schedule";
  return {
    ...r,
    enabled: false,
    spaceId: await keep(r.spaceId),
    conversationId: undefined,
    actions: await seqMap(r.actions, async (a) => {
      if (a.type !== "agent") return a;
      const b = { ...a, space: await keep(a.space) };
      delete b.ai;
      delete b.fullAccess;
      if (scheduled && (b.reply === "auto" || b.reply === "draft")) b.reply = "none";
      if (scheduled && b.failureTo === "chat") delete b.failureTo;
      return b;
    }),
  };
}

/** Why a rule a plugin lists was not created here (shown with the plugin; the others still come in). */
const refused = new Map<string, Record<string, string>>();

/** Only enabled plugins contribute; rules stay disabled and commands wait for trust. */
export async function seedContributions(app: App, p: LoadedPlugin) {
  if (!p.enabled) return;
  const names = await imported(app, p.manifest.id);
  const errors: Record<string, string> = {};
  // 规则可以选包里自带的模板，存规则时要查得到它。
  await seedAnswers(app, p);
  for (const seed of extensions("taskRuleSeeds")) for (const file of p.manifest.rules) {
    if (Object.hasOwn(names, file)) continue;
    try {
      const raw = YAML.parse(readFileSync(join(p.dir, "rules", `${file}.yaml`), "utf8"));
      const input = await portableRule(seed.parse({ ...raw, enabled: false }), async (id) => !!await findSpace(app, id));
      input.actions = input.actions.map((a) => {
        if ((a.type === "agent" || a.type === "watch" || a.type === "meeting-bot") && a.spec && p.manifest.agents.includes(a.spec)) return { ...a, spec: `${p.manifest.id}-${a.spec}` };
        return a;
      });
      await tx(app.db, async () => {
        const rule = await saveRule(app, input, "user", OWNER, { origin: { plugin: p.manifest.id, name: p.manifest.name, file } });
        names[file] = rule.id;
        await remember(app, p, names);
      }, { mode: "deferred" });
    } catch (e) {
      // One rule that cannot come in does not keep the plugin (or its other rules) out.
      delete names[file];
      errors[file] = (e as Error).message;
      console.warn(`[omem] 插件 ${p.manifest.id} 的规则 ${file} 没有创建：${errors[file]}`);
    }
  }
  refused.set(p.manifest.id, errors);
  await seedFlows(app, p);
  for (const [short, s] of Object.entries(p.manifest.mcp)) {
    const name = `${p.manifest.id}-${short}`;
    if (app.config.mcp.servers[name] || (s.command && p.trust !== "trusted" && p.trust !== "builtin")) continue;
    await saveMcpServer(app, name, { description: s.description, readOnly: s.readOnly, command: s.command, args: s.args, url: s.url,
      secrets: Object.fromEntries((s.url ? s.headers : s.env).map((key) => [key, null])) });
  }
}

export async function broughtBy(app: App, p: LoadedPlugin) {
  const rules = await listRules(app), servers = listMcpServers(app), names = await imported(app, p.manifest.id), flows = await imported(app, p.manifest.id, "flows");
  return {
    answers: await broughtAnswers(app, p),
    outlines: packOutlineSets(p.dir).map((set) => ({ name: set.name, errors: checkPackOutlines(set) })),
    // added: put into the flows by this plugin; kept: the owner already had one of that id; error: not added yet, and why.
    flows: p.manifest.flows.map((file) => ({ id: file, added: flows[file] === "added", kept: flows[file] === "kept", exists: flowExists(app, file), error: flowErrors.get(p.manifest.id)?.[file] ?? null })),
    rules: p.manifest.rules.map((file) => {
      const r = rules.find((r) => r.id === names[file]);
      return { file, id: r?.id ?? null, name: r?.name ?? file, enabled: r?.enabled ?? false, created: Object.hasOwn(names, file), error: refused.get(p.manifest.id)?.[file] ?? null };
    }),
    mcp: Object.entries(p.manifest.mcp).map(([short, s]) => {
      const name = `${p.manifest.id}-${short}`, server = servers.find((x) => x.name === name);
      return { name, added: !!server, missing: server ? server.secrets.filter((x) => !x.set).map((x) => x.name) : s.url ? s.headers : s.env };
    }),
  };
}
