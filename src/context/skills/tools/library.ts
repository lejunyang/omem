import { seqFilter } from "../../../core/seq.ts";
import { z } from "zod";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { OWNER, scopeFor, userName } from "../../../core/users.ts";
import { mayOwnSkills, listPersonalSkills, findPersonalSkill, readPersonalSkillFile } from "../personal-skills.ts";
import { skillIndexEntries, skillsOutsideScope, listSkills, skillUsable, findSkill } from "../../../kernel/agent/prompt/specs.ts";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { HttpError } from "../../../core/util.ts";
import { loadSkillGroups } from "../skill-groups.ts";
import { sharedSkillReader } from "../shared-reader.ts";
import { notePersonalSkillRead } from "../skill-promote.ts";
import { ownTurn } from "../../../kernel/tools/turn.ts";
import { markCarried } from "../../../kernel/base/diagnostics/injection-uses.ts";

/**
 * Whose personal skills a call reads and writes (agents/personal-skills.ts): the person the run is for.
 * Nobody's on a borrowed device or for work handed to another one, in a shadow run and in an evaluation
 * arm: those stay on the team's skills. Nor a member's the owner has not (or no longer) given 建自己的技能.
 */
async function personalSkillUser(ctx: Pick<ToolContext, "app" | "boardAccess" | "shadow" | "view" | "userId">) {
  if (ctx.boardAccess || ctx.shadow || ctx.view) return null;
  const user = ctx.userId;
  return await mayOwnSkills(ctx.app, user) ? user : null;
}

export async function hiddenSkills(ctx: ToolContext) {
  // A skill mounted on a space is read where that space is: a run on a borrowed device or handed out keeps to
  // its own scope, a member's run to the spaces they can read without a profile widening their account. The owner's
  // own runs read them all.
  const member = ctx.userId !== OWNER;
  const outside = ctx.boardAccess ? await skillsOutsideScope(ctx.app, ctx.profileSkills, ctx.spaces)
    : member ? await skillsOutsideScope(ctx.app, undefined, await scopeFor(ctx.app, ctx.userId, ctx.spaces)) : undefined;
  // An evaluation arm whose configuration runs without some skills.
  const off = ctx.view?.hideSkills;
  return off?.length ? new Set([...(outside ?? []), ...off]) : outside;
}

// The skills module's tools (src/context/skills/module.ts): in the registry only while it is on.
const def = moduleDef("skills");

async function sharedReader(ctx: ToolContext) {
  const publishedOnly = ctx.role === "guest" || !!ctx.boardAccess || !!ctx.shadow || !!ctx.view;
  const outside = await hiddenSkills(ctx);
  return sharedSkillReader(ctx.app, ctx.userId, { outside, publishedOnly });
}

function groupsForReader(ctx: ToolContext, reader: Awaited<ReturnType<typeof sharedReader>>) {
  const hidden = new Set(reader.outside);
  if (!reader.manage) {
    // Group descriptions and counts must not summarize hidden or unpublished skills.
    const grouped = loadSkillGroups(ctx.app, hidden);
    for (const name of Object.keys(grouped.skills)) {
      const skill = findSkill(ctx.app, name);
      if (!skill || !reader.visible(skill)) hidden.add(name);
    }
  }
  return { hidden, state: loadSkillGroups(ctx.app, hidden) };
}

function registerSkillReadTools() {
  def({
    name: "list_skills",
    write: false,
    description: "列出技能（可复用的做法：步骤、格式、检查清单）。分组里的技能只列分组，group=分组名 列出这一组的技能、用途和是否启用。",
    schema: z.object({ include_drafts: z.boolean().optional(), group: z.string().optional().describe("列出这一组的全部技能（含停用的）") }),
    handler: async (ctx, a) => {
      if (ctx.role === "guest") {
        const { entries } = await skillIndexEntries(ctx.app, [], await hiddenSkills(ctx) ?? new Set(), ctx.profileSkills ?? []);
        return entries.filter(s => !a.group || s.group === a.group).map(s => `- ${s.name}：${s.description}`).join("\n") || "还没有技能。";
      }
      const { skillEnabled } = await import("../skill-groups.ts");
      const { listSkillGroups, readSkillGroup } = await import("../agent-skills.ts");
      const reader = await sharedReader(ctx);
      const { hidden, state } = groupsForReader(ctx, reader);
      if (a.group) {
        const g = readSkillGroup(ctx.app, a.group, state);
        return `# ${g.id}（${g.title}${g.enabled ? "" : "，整组停用"}）\n${g.description || g.autoDescription}\n\n${g.skills.map((x) => `- ${x.name}${x.enabled ? "" : "（停用）"}${x.purpose ? ` [${x.purpose}]` : ""}：${x.description.slice(0, 160)}`).join("\n")}`;
      }
      const list = await seqFilter(listSkills(ctx.app, { includeDrafts: reader.manage && a.include_drafts, exclude: hidden }), async (s) => await skillUsable(ctx.app, s) && !state.skills[s.name]?.group && skillEnabled(state, s.name));
      const groups = listSkillGroups(ctx.app, state).map((g) => `- ${g.id}（分组「${g.title}」，启用 ${g.enabledCount}/${g.count}${g.enabled ? "" : "，整组停用"}）：${g.description || g.autoDescription}`);
      const me = await personalSkillUser(ctx);
      const mine = me ? listPersonalSkills(ctx.app, me, { includeDrafts: a.include_drafts }).filter((x) => !x.shadowed) : [];
      const lines = [...mine.map((x) => `- ${x.name}（个人${x.status === "draft" ? "，已停用" : ""}）：${x.description}`), ...list.map((x) => `- ${x.name}${x.status === "draft" ? "（已停用）" : ""}：${x.description}`), ...groups];
      return lines.length ? lines.join("\n") : "还没有技能。";
    },
  });

  def({
    name: "read_skill",
    write: false,
    description: "读取技能全文（以及它附带的文件列表）。做技能对应的事之前先读。",
    schema: z.object({ name: z.string().describe("技能名，或技能分组名（返回这一组按用途列出的技能）"), file: z.string().optional().describe("读技能目录里的附带文件；分组的 purposes/NN.md 是某个用途下各技能的说明") }),
    handler: async (ctx, a) => {
      const hidden = await hiddenSkills(ctx);
      if (hidden?.has(a.name) || (ctx.role === "guest" && !ctx.profileSkills?.includes(a.name))) throw new HttpError(404, `没有名为 ${a.name} 的技能`);
      await markCarried(ctx.app, ctx.runId, [`skill:${a.name}`]);
      if (ctx.role !== "guest" && !findSkill(ctx.app, a.name)) {
        const { groupHub } = await import("../agent-skills.ts");
        const reader = await sharedReader(ctx);
        const { state } = groupsForReader(ctx, reader);
        const hub = groupHub(ctx.app, a.name, state, reader.manage);
        if (hub) {
          const text = hub.files[a.file ?? "SKILL.md"];
          if (text === undefined) throw new HttpError(404, `分组 ${a.name} 没有文件 ${a.file}`);
          return text;
        }
        // The team's skill of a name wins; without one, the caller's own (never another person's).
        const me = await personalSkillUser(ctx);
        const mine = me ? findPersonalSkill(ctx.app, me, a.name) : null;
        if (me && mine) {
          // Counted once a run: a skill of one's own that is used a lot is worth offering to the team (skill-promote.ts).
          if (!mine.shadowed && mine.status === "active") await notePersonalSkillRead(ctx.app, me, a.name, ctx.runId);
          if (a.file) return readPersonalSkillFile(ctx.app, me, a.name, a.file);
          return `# ${mine.name}（个人技能${mine.status === "draft" ? "，已停用" : ""}）\n${mine.description}\n\n${mine.body}${mine.files.length ? `\n\n附带文件：${mine.files.join(", ")}（要看内容用 read_skill 的 file 参数）` : ""}`;
        }
      }
      const reader = await sharedReader(ctx);
      const sk = reader.detail(a.name);
      if (a.file) {
        return reader.file(sk, a.file);
      }
      return `# ${sk.name}${sk.status === "draft" ? "（已停用）" : ""}\n${sk.description}\n\n${sk.body}${sk.files.length ? `\n\n附带文件：${sk.files.join(", ")}（${sk.dir ? `在 ${sk.dir} 下；` : ""}要看内容用 read_skill 的 file 参数）` : ""}`;
    },
  });
}

function registerShareSkillTool() {
  def({
    name: "share_skill",
    description:
      "把这次对话的人自己的一个技能提给团队：留成一条提议，提给空间的由空间管理者采纳，提给全库的由有 Agent 管理权的人采纳。采纳后变成团队技能，他自己那份随之收掉。调用前先把正文改成团队能直接照做的版本：只和他有关的偏好、称呼和例子拿掉（偏好另用 remember 留给他），引用换成落点读得到的材料；改好的全文给他看过、他同意了再提。",
    schema: z.object({
      name: z.string().describe("他自己的技能名"),
      to: z.string().describe("落点：一个团队空间的 id（只有这个空间里的运行会用到），或 all（全库）"),
      new_name: z.string().optional().describe("团队里用的名字；不填沿用原名，团队里已有同名时必须换"),
      description: z.string().optional().describe("团队版的一句话说明；不填沿用原来的"),
      body: z.string().optional().describe("团队版全文（他确认过的）；不填沿用原文"),
      note: z.string().max(500).describe("为什么值得给团队用，一两句，采纳的人会看到"),
    }),
    handler: async (ctx, a) => {
      const me = await personalSkillUser(ctx);
      if (!me) throw new HttpError(403, "这次运行不能提个人技能");
      const whose = me === OWNER ? "本人" : await userName(ctx.app, me);
      if (!await ownTurn(ctx)) throw new HttpError(403, `提给团队要${whose}在自己的对话里说。这次是后台运行：在回复或报告里建议他提`);
      const { proposeShare } = await import("../skill-share.ts");
      const r = await proposeShare(ctx.app, me, { source: a.name, to: a.to, name: a.new_name, description: a.description, body: a.body, note: a.note }, ctx.runId ?? null);
      return r.applied ? `技能 ${r.name} 已经是${r.where}的团队技能，${whose}自己那份收掉了。`
        : `已把技能 ${r.name} 提给${r.where}（提议 ${r.id}）。管理者决定后会通知${whose}。采纳前个人技能照常能用，改过后请重新提交。`;
    },
  });
}

registerSkillReadTools();
registerShareSkillTool();
