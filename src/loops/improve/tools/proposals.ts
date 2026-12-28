import { def } from "../../../kernel/tools/registry.ts";
import { z } from "zod";
import { changeWords } from "../behavior-changes.ts";
import { runUser } from "../../../kernel/identity/run-subjects.ts";
import { HttpError } from "../../../core/util.ts";
import { checkSharedSkillChanges } from "../../../context/skills/shared-reader.ts";

export function registerProfileChangeTools() {
  def({
    name: "propose_profile_change",
    description:
      "给某个 Agent 档案或内置角色提一条改进：prompt（完整的新正文，只改需要改的地方）、skill（新技能或改后的技能全文）、settings（加减工具、挂卸技能）。prompt 和 settings 等本人在「进化」页确认后才生效；skill 直接保存启用并挂上，宿主用 change_effect / change_reason 告诉本人，本人 7 天内可以撤回（本人亲手写或改过的技能留作建议等本人定）。偏好和经验不要用它，直接 remember(agent=…)。",
    write: true,
    schema: z.object({
      target: z.string().describe("档案名或内置角色名"),
      kind: z.enum(["prompt", "skill", "settings"]),
      title: z.string().describe("一句话：改什么"),
      reason: z.string().describe("依据：本人原话（msg:…）、运行 id、评审意见"),
      change_effect: changeWords.change_effect.describe("kind=skill 时写给本人看：有了这次改动，它以后做事会有什么不同。新技能两三句（干什么、什么时候用、做到哪一步）；改已有技能每处一句“以前怎样 → 现在怎样”。不带内部编号"),
      change_reason: changeWords.change_reason.describe("kind=skill 时写给本人看的一句话：为什么改（本人纠正过什么、哪类事反复出错），不带内部编号"),
      prompt: z.string().optional().describe("kind=prompt：完整的新正文（不含 frontmatter）"),
      skill: z.object({ name: z.string(), description: z.string(), body: z.string() }).optional().describe("kind=skill"),
      settings: z.object({ add_tools: z.array(z.string()).optional(), remove_tools: z.array(z.string()).optional(), add_skills: z.array(z.string()).optional(), remove_skills: z.array(z.string()).optional() }).optional().describe("kind=settings"),
    }),
    handler: async (ctx, a) => {
      if (await runUser(ctx.app, ctx.runId) !== ctx.userId) throw new HttpError(403, "只能在自己的运行里提议");
      const { createProposal } = await import("../../../context/profiles/proposals/store.ts");
      const { applyReviewSkill } = await import("../proposals/learning.ts");
      const content = a.kind === "prompt" ? { prompt: a.prompt } : a.kind === "skill" ? a.skill : a.settings;
      if (!content) throw new HttpError(400, `kind=${a.kind} 需要对应的 ${a.kind} 参数`);
      // An agent's skill change is in use at once, whoever proposes it (a profile's review, the assistant in a conversation): the owner's standing word. Told, and taken back from its notice.
      if (a.kind === "skill" && ctx.actor === "agent" && !ctx.shadow && ctx.runId) {
        if (a.skill) await checkSharedSkillChanges(ctx, [a.skill.name]);
        const r = await applyReviewSkill(ctx, { target: a.target, title: a.title, reason: a.reason, content, effect: a.change_effect, why: a.change_reason });
        if (r.waits) return `技能 ${r.name} 是本人自己写或改过的，没有直接换成这一版：已作为建议 ${r.id} 等本人在「进化」页确认。`;
        return `技能 ${r.name} 已${r.created ? "新建" : "更新"}并启用${r.mounted.length ? `，挂到 ${r.mounted.join("、")}` : ""}（记录 ${r.id}）。已经告诉本人改了什么，本人 7 天内可以撤回。`;
      }
      const id = await createProposal(ctx.app, { target: a.target, kind: a.kind, title: a.title, reason: a.reason, content, runId: ctx.runId });
      return `已提交建议 ${id}，等本人在「进化」页确认。`;
    },
  });

  def({
    name: "read_change", readsOwnerData: true,
    write: false,
    description: "读授权范围内的一条进化记录：助手对技能、档案、规则、关注的一次改动（改动前后各段），或复盘提的一条提议（提议的全文、和现在在用的差在哪），以及它接着哪条改的、之后又被接着改过几次。本人在进化页点“接着改”时，他的消息后面附着记录编号。",
    schema: z.object({ id: z.string().describe("记录编号，如 change:… 或 proposal:…（本人消息后面的说明里给出）") }),
    handler: async (ctx, a) => {
      return (await import("../evolution.ts")).readChangeFor(ctx, a.id);
    },
  });

  def({
    name: "revise_proposal", readsOwnerData: true,
    description: "在对待定档案提议点“接着改”打开的对话里修改提示词或设置。成员保存草稿，由有决定权的人确认后生效。本机账号本人明确要求时直接用上，7 天内可撤回。技能的提议不用它：用 save_skill 保存改好的全文。",
    write: true,
    schema: z.object({
      ...changeWords,
      id: z.string().describe("提议编号（本人消息后面的说明里给出）"),
      prompt: z.string().optional().describe("提示词的提议：改好的完整正文（不含 frontmatter）"),
      add_tools: z.array(z.string()).optional().describe("设置的提议：要加的工具"),
      remove_tools: z.array(z.string()).optional().describe("设置的提议：要去掉的工具"),
      add_skills: z.array(z.string()).optional().describe("设置的提议：要挂的技能"),
      remove_skills: z.array(z.string()).optional().describe("设置的提议：要卸的技能"),
    }),
    handler: async (ctx, a) => {
      const { id, ...input } = a;
      const r = await (await import("../evolution.ts")).reviseProposal(ctx, id.replace(/^proposal:/, ""), input);
      if (r.pending) return `已修改档案「${r.target}」的提议，等有决定权的人确认后生效。`;
      return `已按本人说的改好并用上（${r.target}）。这次改动已经记进进化页、告诉了本人，7 天内可以撤回；原提议标成已有新版本。`;
    },
  });
}
