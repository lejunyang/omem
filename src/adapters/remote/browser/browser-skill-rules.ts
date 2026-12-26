import { createAsk, registerAskAction, cancelAsk } from "../../../kernel/asks/asks.ts";
import { currentRules, digest, saveOperationRules } from "../../../kernel/agent/commands/operation-policy.ts";
import { readSkillFile } from "../../../kernel/agent/prompt/specs.ts";
import { audit } from "../../../kernel/identity/permissions.ts";
import type { App } from "../../../core/app.ts";
import { all } from "../../../core/db.ts";
import { operationRuleSchema, type OperationRule } from "../../../core/config.ts";
import { OWNER } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { BROWSER_STEPS_FILE, browserWrite, validateBrowserSteps, writeKey, type BrowserSteps, type BrowserWrite } from "./browser-steps.ts";
import { z } from "zod";
import { createContext, Script } from "node:vm";

const handler = "browser-skill-writes";
const writesVersion = (writes: BrowserWrite[]) => digest(writes.map(writeKey).sort());
const ruleId = (skill: string, write: BrowserWrite) => `browser-skill/${skill}/${digest(writeKey(write)).slice(0, 24)}`;
function approved(app: App, skill: string, w: BrowserWrite) {
  return currentRules(app).some(r => r.enabled && r.action === "allow" && r.scope?.skill === skill &&
    r.match.kind === "http" && r.match.source === "browser" && r.match.host === w.host && r.match.pathRegex === w.pathRegex &&
    r.match.methods?.length === 1 && r.match.methods[0] === w.method && !r.match.body);
}
async function pending(app: App, skill: string) {
  return all<{ id: string; context: string }>(app.db,
    "select id,context from asks where status='pending' and tool='browser_replay' and json_extract(context,'$.handler')=? and json_extract(context,'$.skill')=? order by created_at desc limit 200", handler, skill);
}
const coversPath = new Script("new RegExp(pattern).test(path)");
function keptRule(rule: OperationRule, writes: BrowserWrite[]) {
  const m = rule.match;
  if (m.kind !== "http" || m.source !== "browser" || !m.methods?.length) return false;
  if (m.methods.every(method => writes.some(w => w.method === method && w.host === m.host && w.pathRegex === m.pathRegex))) return true;
  // Only the per-request card issues browser/ IDs with an escaped, anchored literal path.
  if (!rule.id.startsWith("browser/") || !m.pathRegex) return false;
  const path = m.pathRegex.slice(1, -1).replace(/\\(.)/g, "$1");
  if (!path.startsWith("/") || "^" + path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$" !== m.pathRegex) return false;
  return m.methods.every(method => writes.some(w => {
    if (w.method !== method || w.host !== m.host) return false;
    // Skill files accept regular expressions; keep the same time budget as operation matching.
    try { return !!coversPath.runInContext(createContext({ pattern: w.pathRegex, path }), { timeout: 25 }); }
    catch { return false; }
  }));
}
/** Every skill file write/delete shares this lifecycle, including the owner's file editor. */
export async function reconcileSkillBrowserRules(app: App, skill: string, data?: BrowserSteps, runId: string | null = null) {
  const rules = currentRules(app);
  const next = rules.filter(r => r.scope?.skill !== skill || (data && (r.action !== "allow" || keptRule(r, data.writes))));
  if (next.length !== rules.length) {
    await saveOperationRules(app, next);
    await audit(app, OWNER, "browser.skill-rules", skill, { removed: rules.length - next.length });
  }
  const version = data && writesVersion(data.writes);
  for (const row of await pending(app, skill)) {
    if (JSON.parse(row.context).writesVersion !== version) await cancelAsk(app, row.id, "技能的写接口已变化，请以新的确认清单为准");
  }
  if (!data) return;
  const missing = data.writes.filter(w => !approved(app, skill, w));
  if (!missing.length) return;
  const existing = (await pending(app, skill)).find(row => JSON.parse(row.context).writesVersion === version);
  if (existing) return existing.id;
  const ask = await createAsk(app, {
    runId, userId: OWNER, tool: "browser_replay", allowText: false,
    question: [
      `技能〈${skill}〉回放时会调这些写接口，以后照这个技能回放不再问？`,
      "**现在**：技能已保存。下面只列还没批准的写接口。",
      "**做法**：确认后只对这个技能的回放放行。临场操作和其他技能沿用原规则。选择暂不批准，技能仍可用，不在场时写请求逐次审批。",
      "**依据**：方法、主机和路径模式见清单；接口来自技能的步骤文件。",
    ].join("\n\n"),
    options: [{ label: "批准这个技能的接口" }, { label: "暂不批准" }],
    ui: { view: [{ type: "table", columns: ["方法", "主机", "路径模式", "说明"], rows: missing.map(w => [w.method, w.host, w.pathRegex, w.note ?? ""]) }] },
    context: { handler, skill, writesVersion: version, writes: missing },
  });
  return ask.id;
}

registerAskAction(handler, async (app, ask, context) => {
  if (ask.userId !== OWNER || ask.answeredBy !== OWNER) throw new HttpError(403, "只有本人可以批准技能的写接口");
  if (ask.choice === 1) return "技能已保存，写请求沿用原来的审批规则。";
  if (ask.choice !== 0) throw new HttpError(400, "请选择批准或暂不批准");
  const skill = String(context.skill);
  const data = validateBrowserSteps(readSkillFile(app, skill, BROWSER_STEPS_FILE));
  if (writesVersion(data.writes) !== context.writesVersion) throw new HttpError(409, "技能写接口已变化，请确认最新清单");
  const writes = z.array(browserWrite).max(200).parse(context.writes);
  const available = new Set(data.writes.map(writeKey));
  if (writes.some(w => !available.has(writeKey(w)))) throw new HttpError(409, "这份清单中的接口已不属于技能，请确认最新清单");
  const missing = writes.filter(w => !approved(app, skill, w));
  const additions = missing.map(w => operationRuleSchema.parse({
    id: ruleId(skill, w), revision: 1, enabled: true, title: `技能〈${skill}〉：${w.method} ${w.pathRegex}`, action: "allow",
    scope: { members: [OWNER], skill }, match: { kind: "http", source: "browser", methods: [w.method], host: w.host, pathRegex: w.pathRegex },
  }));
  // Existing explicit deny/approve rules keep their priority.
  const ids = new Set(additions.map(r => r.id));
  await saveOperationRules(app, [...currentRules(app).filter(r => !ids.has(r.id)), ...additions]);
  await audit(app, OWNER, "browser.skill-rules", skill, { askId: ask.id, added: additions.length });
  return `已批准技能〈${skill}〉的 ${additions.length} 个写接口，只在这个技能回放时生效。`;
});
