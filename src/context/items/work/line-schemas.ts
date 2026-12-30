import { operations } from "../../../kernel/asks/actions/schema.ts";
import { z } from "zod";
import { CHANGE_TYPES } from "../changes/change-step-store.ts";

/** What the tools of work lines take (items/lines.ts); kept apart so agents/tools.ts reads them without loading the lines module. */
export const NEXT_KINDS = ["read", "test", "code", "ask", "data"] as const;

/** What a person on a shared line cares about (items/people.ts Focus): change types, words a change mentions, a sentence. */
export const focusSchema = z.object({
  types: z.array(z.enum(CHANGE_TYPES)).max(11).default([]).describe("变化的种类：scope 范围 / decision 决定 / deadline 时间 / blocker 阻塞 / info 其他 / stage 阶段 / result 结果 / owner 负责人 / resolved 风险解除 / todo 待办 / question 问题"),
  words: z.array(z.string().trim().min(1).max(12)).max(8).default([]).describe("变化里提到就算的词，如 提测、缺陷、发布"),
  note: z.string().trim().max(120).default("").describe("一句话说明他关心什么"),
});

/** `submit_line_state`: where a line stands as of today, and at most three next steps. */
export const lineStateSchema = z.object({
  now: z.string().trim().min(1).max(120).describe("一句“截至今天……”：这条线到哪了、卡在哪，120 字以内"),
  people: z.array(z.object({
    name: z.string().trim().min(1).max(40),
    open_id: z.string().trim().max(80).optional().describe("飞书 open_id（材料里有就填）"),
    role: z.string().trim().min(1).max(40).describe("在这条线上做什么：负责后端、提需求、测试、评审……"),
  })).max(8).default([]),
  weeks: z.array(z.object({
    label: z.string().trim().min(1).max(20).describe("本周·至今N天 / 上周 / 2周前 / 3周前"),
    text: z.string().trim().min(1).max(200).describe("这一周一句话；没动就写“暂无进展”"),
  })).max(4).default([]),
  next: z.array(z.object({
    operations,
    text: z.string().trim().min(1).max(200).describe("具体要做的一步"),
    why: z.string().trim().max(400).default("").describe("为什么现在做它"),
    refs: z.array(z.string().trim().max(200)).max(10).default([]).describe("依据：src:…#L…、mem:…、事项 id、阶段、指标名"),
    kind: z.enum(NEXT_KINDS).describe("read 读材料理清 / test 写或跑测试 / code 改代码 / ask 去问人 / data 看数据"),
    ask: z.string().trim().min(4).max(80).optional().describe("这一步要本人点头才能做时才填（追加预算、推送、对外发消息、改线上、有不可逆的动作）：用一句大白话问本人，例如“要再给 2 小时预算把滚轮验收做完吗？”。不写提交号、分支名、工具名。只读、可撤回的步骤不填，宿主直接开始做；code 一律会先问本人，最好也填"),
  })).max(3).default([]),
  phase: z.object({
    state: z.enum(["active", "watching", "done", "cancelled"]).describe("active 还在做 / watching 做完了、上线后还要看一阵 / done 确实结束了 / cancelled 不做了"),
    reason: z.string().trim().min(1).max(300).describe("依据的一句话：需求已全量、流程走完、工作项都结了、本人说做完了……"),
    refs: z.array(z.string().trim().max(200)).max(10).default([]).describe("依据：src:…#L…、mem:…、事项 id、阶段"),
    confidence: z.number().min(0).max(1).describe("把握，0 到 1"),
    days: z.number().int().min(1).max(365).optional().describe("watching 时建议观察几天（宿主最多按 60 天算）"),
  }).optional().describe("这条线到了哪一段（没把握就不填）：宿主按把握决定进入观察、结束，拿不准的问本人一次"),
  summary: z.string().trim().min(1).max(4000).optional().describe("只在给结束的线写收尾时填：做成了什么、关键决定、上线后数字怎么样、还剩什么"),
  for_people: z.array(z.object({
    user_id: z.string().trim().min(1).max(100).describe("任务“跟进人”里列出的 user_id"),
    text: z.string().trim().min(1).max(120).describe("一句“和你有关的”：按他的角色和关注点，只用他能看到的事项和这条线的材料写"),
    focus: focusSchema.optional().describe("只在他还没设关注点时填：按他的角色提议他关心哪些变化"),
  })).max(12).default([]).describe("只有共同的线（任务里有“跟进人”）才交：每个跟进人一句；和上次写给他的一样就不交他那一项"),
});


/** `propose_lines`: the lines the nightly work-state sees the owner pushing on; a new one becomes a line the assistant keeps by itself. */
export const proposeSchema = z.object({
  lines: z.array(z.object({
    name: z.string().trim().min(1).max(60).describe("线的名字：本人要达成的一件事（“退款改造上线”），不是群名或文档名"),
    goal: z.string().trim().max(400).default("").describe("目标：做成什么样算完，带截止时间（有就写）"),
    why: z.string().trim().min(4).max(300).describe("为什么这是本人在推动、还没结束的事：本人最近在这件事上做了什么、还剩什么没做（一句话，带依据）。已经结束的、别人负责而本人只是旁观的，不交"),
    items: z.array(z.string().trim()).max(30).default([]).describe("属于这条线的事项 id：只列本人自己的、还开着的"),
    chats: z.array(z.string().trim()).max(20).default([]).describe("在聊这件事的群：chat_id（oc_…）或群聊材料 src:…"),
    sources: z.array(z.string().trim()).max(30).default([]).describe("相关的文档、会话材料：src:…"),
  })).min(1).max(8),
});
