import { z } from "zod";
import { moduleDef } from "../../kernel/tools/registry.ts";
import { changeWords, beforeBehavior, noteBehavior, ownerSaid } from "../../loops/improve/behavior-changes.ts";
import type { ToolContext } from "../../kernel/tools/context.ts";
import { HttpError, truncate } from "../../core/util.ts";
import { OWNER, userName, nameForOthers } from "../../core/users.ts";
import { mayOwnSkills, findPersonalSkill, savePersonalSkill } from "../../context/skills/personal-skills.ts";
import { notify } from "../../kernel/asks/notify.ts";
import { ownTurn, checkProfile, ownProfile } from "../../kernel/tools/turn.ts";
import { browserStepsSchema, BROWSER_STEPS_FILE, validateBrowserSteps } from "../../adapters/remote/browser/browser-steps.ts";
import { can } from "../../kernel/identity/permissions.ts";
import { readersFor } from "../../kernel/identity/run-subjects.ts";
import { findSkill, skillHeld, skillEditedByOwner, saveSkill, findAgentSpec, saveAgentSpec } from "../../kernel/agent/prompt/specs.ts";
import { one } from "../../core/db.ts";
import { upkeepRoles } from "../../core/config.ts";
import { moduleRoleFile } from "../../kernel/agent/role-catalog.ts";
import { updateRoleMeta } from "../../kernel/agent/prompt/builtin-roles.ts";
import { addRunEvent } from "../../kernel/agent/run/runs.ts";
import { checkSharedSkillChanges, hiddenSkills } from "../../context/skills/shared-reader.ts";

// The skills module's tools (src/context/skills/module.ts): in the registry only while it is on.
const def = moduleDef("skills");

function registerOrganizeSkillsTool() {
  def({
    name: "organize_skills",
    description:
      "整理技能分组（含从 Agent 自带目录收进来的技能）：把技能放进分组（group，null 移出分组）、写它在组里的用途（purpose，组的总入口按用途分节列出）、启用或停用（enabled）；给分组写标题、一句话说明（description：做哪类事时该读这一组，Agent 只看得到这句）或整组停用。一次可改多项。",
    write: true,
    schema: z.object({
      ...changeWords,
      skills: z.array(z.object({ name: z.string(), group: z.string().nullable().optional(), purpose: z.string().nullable().optional().describe("几个字的用途，如“日志与监控”“数据库”"), enabled: z.boolean().optional() })).max(400).optional(),
      groups: z.array(z.object({ id: z.string(), title: z.string().optional(), description: z.string().optional(), enabled: z.boolean().optional() })).max(50).optional(),
    }),
    handler: async (ctx, a) => {
      await checkSharedSkillChanges(ctx, a.skills?.map(s => s.name) ?? [], a.groups?.map(g => g.id));
      const { organizeSkills } = await import("../../context/skills/agent-skills.ts");
      const target = { kind: "skill-groups", id: "skill-groups" } as const;
      const before = await beforeBehavior(ctx, target);
      const r = organizeSkills(ctx.app, { skills: a.skills, groups: a.groups }, ctx.role === "skill-organizer" ? "organizer" : ctx.actor);
      await noteBehavior(ctx, target, "技能分组", before, a);
      return `已更新 ${r.changed} 项。${r.kept.length ? `本人定过、没有改：${r.kept.join("、")}。` : ""}`;
    },
  });
}

/**
 * save_skill with scope=personal: the skill of the person this run is for, read by their own runs only
 * (docs/v2/context/personal-skills.md 第 3 节). Written on that person's word in their own conversation; a
 * background run for them leaves it to them. They are told, and one they deleted is not written again
 * within the month unless they ask.
 */
async function savePersonalFromTool(ctx: ToolContext, a: { name: string; description: string; body: string; files?: Record<string, string>; owner_request?: string; change_effect?: string; change_reason?: string }) {
  if (ctx.boardAccess || ctx.shadow || ctx.view) throw new HttpError(403, "这次运行不能存个人技能");
  const me = ctx.userId;
  const whose = me === OWNER ? "本人" : await userName(ctx.app, me);
  if (!await mayOwnSkills(ctx.app, me)) throw new HttpError(403, `${await nameForOthers(ctx.app, OWNER)}还没有给${whose}打开“建自己的技能”`);
  if (!await ownTurn(ctx)) throw new HttpError(403, `个人技能只在${whose}自己的对话里、按他的话存。这次是后台运行：把想固定下来的做法写进回复或报告，由他决定要不要存`);
  const prev = findPersonalSkill(ctx.app, me, a.name);
  const byAgent = ctx.actor === "agent" && !!ctx.runId;
  if (byAgent && !a.owner_request) {
    const { contentVersion, mayPropose } = await import("../../context/items/choices.ts");
    const taken = await mayPropose(ctx.app, me, "skill", `personal:${a.name}`, contentVersion(a.body.trim()));
    if (!taken.ok) throw new HttpError(409, `${whose} ${taken.at.slice(0, 10)} 删掉过个人技能 ${a.name}：一个月内不要自己再存同样的。他这一轮明确要求时带上 owner_request（他的原话）再保存`);
  }
  const sk = savePersonalSkill(ctx.app, me, { name: a.name, description: a.description, body: a.body, files: a.files, status: "active" }, ctx.actor === "agent" ? "agent" : "user");
  if (byAgent) {
    const body = [a.change_effect?.trim(), a.change_reason?.trim() && `原因：${a.change_reason.trim()}`, "只有为你跑的运行会用到它；在技能页的“我的”里可以改、停用或删除。"].filter(Boolean).join("\n");
    await notify(ctx.app, { userId: me, title: `${prev ? "改了" : "新建了"}你的个人技能「${sk.name}」`, body, link: `#/agents?tab=skills&mine=${sk.name}`, runId: ctx.runId, urgency: "silent", agentInitiated: true });
  }
  return `已存成${whose}自己的技能 ${sk.name}，已经生效：只有为${whose}跑的运行会用到，别的成员看不到。`;
}

function registerSaveSkillTool() {
  def({
    name: "save_skill",
    description:
      "新建或修改技能：把一套做法（步骤、格式、命令、检查清单）写成可复用的 SKILL.md。保存后就生效，宿主告诉本人改了什么，本人 7 天内可以撤回；你自己提炼的（本人没要求）也一样，所以做法确实固定了再存。本人停用的、撤回过的，只有本人这一轮明确要求（带 owner_request）才改。scope=personal 存成这次对话的人自己的技能：只有为他跑的运行会用到，只能带 references/ 下的 Markdown，不挂档案；只是偏好（格式、语气、习惯）用 remember，不建技能。",
    schema: z.object({
      ...changeWords,
      scope: z.enum(["team", "personal"]).optional().describe("team：全库共用的技能（要有改技能和档案的权限）；personal：这次对话的人自己的技能。不填时有权限的人存 team，其余存 personal"),
      name: z.string().describe("小写字母、数字、连字符"),
      description: z.string().describe("一句话：做什么、什么时候用"),
      body: z.string().describe("Markdown 正文：何时用、步骤、示例、注意事项"),
      files: z.record(z.string(), z.string()).optional().describe("附带文件（模板、脚本），文件名 → 内容"),
      from_recording: z.string().optional().describe("从远程操作的录制建技能时填录制 id：录制调用的接口、参数来源和页面用到的响应字段存成 recording/requests.md，正文仍由你写"),
      browser_steps: browserStepsSchema.optional().describe("固定步骤的完整 browser/steps.json；每步 sourceStep 指向录制步骤，writes 只能使用录制关联的写接口。宿主核对后保存"),
      recording_requests: z.array(z.string()).optional().describe("和 from_recording 一起用：只保存完成这件事用到的接口，每项是 read_recording 里接口的一段（如 \"POST /api/permission/bind\"）或完整请求编号（req-12，保存该次调用的示例和对应关系）；不填时保存略去埋点、静态资源、预检、轮询后的全部接口"),
      /** Which agent this skill belongs to: main assistant teaching a spec names it; a run inside a spec defaults to itself. */
      agent: z.string().optional().describe("把技能挂到哪个 Agent 档案或内置角色（如 reviewer，必须存在）；在某个档案或角色内运行时不填默认挂到自己；不挂任何档案（建共享技能）用 attach=false"),
      attach: z.boolean().optional().describe("保存后是否挂到目标档案，默认 true；false 表示只建技能、不改任何档案"),
    }),
    handler: async (ctx, a) => {
      const [caller, member] = readersFor(ctx);
      const manages = await can(ctx.app, caller, "agents.manage") && (!member || await can(ctx.app, member, "agents.manage"));
      if (member) {
        // Neither person's own turn. Recordings also belong to a single account.
        if (!manages || a.scope === "personal") throw new HttpError(403, "为成员办事时只能保存双方都有权管理的团队技能，个人技能请在自己的对话里保存");
        if (a.from_recording !== undefined || a.browser_steps !== undefined || a.files?.[BROWSER_STEPS_FILE] !== undefined)
          throw new HttpError(403, "为成员办事时不能把个人录制存成团队技能");
        await checkSharedSkillChanges(ctx, [a.name]);
      }
      if ((a.scope ?? (manages ? "team" : "personal")) === "personal") {
        if (a.agent !== undefined || a.attach === true || a.from_recording !== undefined || a.browser_steps !== undefined || a.recording_requests !== undefined)
          throw new HttpError(400, "个人技能不挂档案，也不带录制和浏览器固定步骤：去掉 agent、attach、from_recording、browser_steps、recording_requests");
        return savePersonalFromTool(ctx, a);
      }
      if (!manages) {
        // A member's change to a team skill waits for whoever manages skills (docs/v2/context/personal-skills.md 5.4).
        const me = ctx.userId, whose = await userName(ctx.app, me), keeper = await nameForOthers(ctx.app, OWNER);
        if (!findSkill(ctx.app, a.name) || (await hiddenSkills(ctx))?.has(a.name)) throw new HttpError(403, `团队技能只有${keeper}和管理员能新建。要存成${whose}自己的技能用 scope=personal，之后可以用 share_skill 提给团队`);
        if (a.agent !== undefined || a.attach === true || a.from_recording !== undefined || a.browser_steps !== undefined || a.recording_requests !== undefined || Object.keys(a.files ?? {}).length)
          throw new HttpError(400, "给团队技能提改动只能改说明和正文：去掉 files、agent、attach、from_recording、browser_steps、recording_requests");
        if (!await ownTurn(ctx)) throw new HttpError(403, `给团队技能提改动要${whose}在自己的对话里说。这次是后台运行：在回复或报告里写清想改哪里`);
        const { createProposal } = await import("../../context/profiles/proposals/store.ts");
        const title = truncate((a.change_effect?.trim() || a.description).replace(/\s+/g, " ").trim(), 160);
        const id = await createProposal(ctx.app, { target: "assistant", kind: "skill", title, reason: [`${whose} 提的改动。`, a.change_reason?.trim()].filter(Boolean).join("\n\n"),
          content: { name: a.name, description: a.description, body: a.body, attach: false, from: me }, runId: ctx.runId ?? null });
        await notify(ctx.app, { userId: OWNER, title: `${whose} 想改团队技能「${a.name}」`, body: [title, a.change_reason?.trim() && `原因：${a.change_reason.trim()}`, "在进化页里对照着看，采纳后生效。"].filter(Boolean).join("\n"), link: "#/evolution", runId: ctx.runId, urgency: "later" });
        return `团队技能 ${a.name} 没有直接改：已留成提议 ${id}，等${keeper}或管理员采纳，采不采纳都会通知${whose}。`;
      }
      const methodBatch = ctx.runId && await one(ctx.app.db, "select 1 from runs where id = ? and kind = 'distill' and json_extract(input, '$.group') = 'method'", ctx.runId);
      if (methodBatch && (a.attach === true || a.agent !== undefined || a.from_recording !== undefined || a.browser_steps !== undefined || a.recording_requests !== undefined || Object.keys(a.files ?? {}).some((f) => !/^references\/.+\.md$/.test(f))))
        throw new HttpError(400, "查法只能改技能正文和 references/ 下的 Markdown，不改档案、录制或操作规则");
      let files = a.files;
      const steps = a.browser_steps ?? files?.[BROWSER_STEPS_FILE];
      if (steps !== undefined) {
        const data = validateBrowserSteps(steps);
        const { verifySkillBrowserSteps } = await import("../../adapters/remote/recording/recordings.ts");
        await verifySkillBrowserSteps(ctx.app, a.from_recording ?? data.recording, ctx.userId, data);
        files = { ...files, [BROWSER_STEPS_FILE]: JSON.stringify(data, null, 2) };
      }
      if (a.from_recording) {
        const { skillFilesOf } = await import("../../adapters/remote/recording/recordings.ts");
        files = { ...await skillFilesOf(ctx.app, a.from_recording, ctx.userId, a.recording_requests), ...files };
      }
      const targetSkill = { kind: "skill", id: a.name } as const;
      const fileNames = Object.keys(files ?? {});
      // Not on the owner's word in this turn: a skill the owner switched off, or a change they took back, is left
      // alone. A role whose job is tidying up (a nightly tidy-up, nobody asked) also leaves a text that is the
      // owner's own hand: its version waits as a proposal, as a profile review's does.
      if (ctx.actor === "agent" && ctx.runId) {
        const { contentVersion, mayPropose, recordChoice } = await import("../../context/items/choices.ts");
        const taken = await mayPropose(ctx.app, OWNER, "skill", a.name, contentVersion(a.body.trim()));
        if (await ownerSaid(ctx.app, ctx.runId, a.owner_request)) {
          if (!taken.ok) await recordChoice(ctx.app, { userId: OWNER, kind: "skill", target: a.name, choice: "keep", via: "chat" });
        } else {
          const ask = "本人这一轮明确要求改它时，带上 owner_request（本人的原话）再保存";
          if (!taken.ok) throw new HttpError(409, `本人 ${taken.at.slice(0, 10)} 撤回过技能 ${a.name} 的这类改动：一个月内不要自己再做同样的。${ask}`);
          const prev = findSkill(ctx.app, a.name);
          if (prev && skillHeld(ctx.app, a.name)) throw new HttpError(409, `本人停用了技能 ${a.name}，没有改它。${ask}`);
          if (prev && upkeepRoles.has(ctx.role ?? "") && await skillEditedByOwner(ctx.app, a.name)) {
            const { OWNER_EDITED, holdSkillForOwner } = await import("../../loops/improve/proposals/learning.ts");
            if (fileNames.length) throw new HttpError(409, `技能 ${a.name} 的正文是本人亲手写或改过的，没有直接换；带附带文件的改动留不成建议，在报告里写清想改哪里、为什么，由本人决定。`);
            const target = a.agent ? checkProfile(ctx, a.agent) : "assistant";
            const id = await holdSkillForOwner(ctx.app, { target, name: a.name, description: a.description, body: a.body, effect: a.change_effect, why: a.change_reason, runId: ctx.runId });
            return `技能 ${a.name} 的正文是本人亲手写或改过的，没有直接换成这一版：已留作建议 ${id}（${OWNER_EDITED}），本人在「进化」页里采纳后生效。`;
          }
        }
      }
      const target = !methodBatch && a.attach !== false ? a.agent ?? ownProfile(ctx) : null;
      if (target) {
        checkProfile(ctx, target);
        // A disabled module still reserves its role names, but cannot accept a skill.
        moduleRoleFile(target);
      }
      const before = await beforeBehavior(ctx, targetSkill, fileNames);
      const sk = await saveSkill(ctx.app, { name: a.name, description: a.description, body: a.body, files, status: "active", runId: ctx.runId }, ctx.actor);
      await noteBehavior(ctx, targetSkill, sk.name, before, a, fileNames);
      if (a.from_recording) await (await import("../../adapters/remote/recording/recordings.ts")).updateRecording(ctx.app, a.from_recording, { skill: sk.name });
      if (target) {
        const spec = findAgentSpec(ctx.app, target);
        const mount = { kind: spec ? "agent" : "role", id: target } as const;
        const priorMount = await beforeBehavior(ctx, mount);
        if (spec) {
          if (!spec.skills.includes(sk.name)) saveAgentSpec(ctx.app, { name: target, skills: [...spec.skills, sk.name] }, ctx.actor);
        } else updateRoleMeta(ctx.app, target, (m) => (m.skills.includes(sk.name) ? m : { ...m, skills: [...m.skills, sk.name] }), ctx.actor);
        await noteBehavior(ctx, mount, target, priorMount, { ...a, change_effect: `「${target}」以后可以用技能「${sk.name}」。` });
      }
      const where = target ? `，并挂到 ${target}` : "";
      if (ctx.role === "dreamer" && ctx.runId && target) await addRunEvent(ctx.app, ctx.runId, "dream-skill", { name: sk.name, agent: target });
      return `已保存技能 ${sk.name}${where}，已经生效${ctx.actor === "agent" && ctx.runId ? "；宿主会告诉本人改了什么，本人 7 天内可以撤回" : ""}。`;
    },
  });
}

registerOrganizeSkillsTool();
registerSaveSkillTool();
