import { fakeCloudReceipt } from "./fake-cloud-probe.ts";
import { expect, it } from "vitest";
import { createSpace } from "../src/core/spaces.ts";
import { agentProfileSchema, roleNames, type RoleName } from "../src/core/config.ts";
import type { RunKind } from "../src/agents/runs.ts";
import { FRONT_TOOLS } from "../src/agents/front-desk.ts";
import { prepareRun, type PreparedRun } from "../src/agents/runner.ts";
import { seedBuiltinSkills } from "../src/agents/specs.ts";
import { revokeToolToken } from "../src/agents/tools.ts";
import { agentSpecSchema } from "../src/agents/specs.ts";
import { testApp } from "./helpers.ts";

// Measurements with the fixed fixture below. The shell bridge preamble is 39 characters
// longer than MCP's. Allow each measurement up to 64 extra characters across all five blocks.
// Re-measured affected roles after integrating quiet outcomes, change receipts and the new role sections.
const measured: Record<RoleName, [kind: RunKind, mcpChat: number, mcpBackground: number, noneChat: number, noneBackground: number]> = {
  // 实测 2026-11-28：加了“确认跑偏后先停下这一轮再发话”之后。
  supervisor: ["supervise", 5543, 5543, 2500, 2500],
  // 实测 2026-12-01：只挂确定属于在办事项的提交、不问本人之后。
  "commit-claim": ["commit-claim", 4474, 4579, 2072, 2072],
  // The item-follow role now classifies actual next steps and records their completion conditions.
  // 实测 2026-12-02：输入分整理结果和原始行两节、整理说错了先读原件再修订之后。
  "item-follow": ["item-follow", 6219, 6324, 3817, 3817],
  // 实测：加上三种下一步的分法，以及本人自己做的阶段由对账认结果之后。
  "flow-reconcile": ["flow-reconcile", 6296, 6296, 3616, 3616],
  // Mid-round branch sync: the assistant passes `sync` and waits on the round, the coder calls sync_branch.
  // 情境 became 持续跟进的规则: the assistant's note on save_situation says what to call it with the owner.
  // 实测 2026-11-25：中途交付和编码补充的说明已计入。
  // main 的预算已计入长期 AI 规则和查数结果的存放约定。MCP 对话另含长任务跟进工具说明。
  // 实测 2026-11-29：技能目录每行不再带文件路径之后（11 个内置技能，少约 1,800 字）。
  // 主助手的 MCP 对话含本人浏览器的站点边界及等待审批后结果的说明。
  // 实测 2026-12-01：自动建事项要写 follow / my_step（共同说明），简报对着变短的“今天”卡写，item-keeper 加“到期前看一眼”，work-state 自己归线之后。
  // 实测 2026-12-01：助手自己提炼的技能保存就生效（共同说明一句，dreamer 的第 6、6a 条）之后：assistant、heartbeat、dreamer、listen-coach。
  // 实测：合入 say 和按任务形状分头做的说明后，MCP 对话为 20736 字符。
  "assistant": ["agent", 20736, 19474, 1679, 1581],
  // 实测 2026-11-29：新页面放进目录、参照知识库层级的一条之后。
  // 实测 2026-11-30：四档改成对着“这个空间收什么”来定之后（ingest、triager）。
  // 实测 2026-12-02：整理改交整理结果（record_findings，带 whole_chat）、加“群和人的画像”一节之后。
  "ingest": ["ingest", 11590, 11499, 5750, 5750],
  // 实测 2026-11-29：加了成员个人空间里的文档怎么归（member / allowed / stay）之后。
  // 实测 2026-12-02：旁证多了群画像（chatProfile）之后。
  "archivist": ["archive", 4942, 4942, 2754, 2754],
  // 实测 2026-11-28：加了“优先是倾向、只用别用才写规则”之后。
  "ai-policy-writer": ["ai-policy-draft", 2973, 2973, 1958, 1958],
  "archive-rule-writer": ["archive-rule-draft", 3106, 3106, 2091, 2091],
  // 实测 2026-11-29：目录名用页面标题的语言、参照知识库层级之后（wiki-organizer 同）。
  // 实测 2026-12-02：聊天原件先看群画像和整理结果、按引用读那几行之后（wiki-planner、wiki-writer）。
  "wiki-planner": ["wiki-plan", 6107, 6107, 3919, 3919],
  "wiki-writer": ["wiki-write", 6225, 6225, 3921, 3921],
  "wiki-linter": ["wiki-lint", 5092, 5197, 2574, 2574],
  "wiki-organizer": ["wiki-organize", 4593, 4698, 2712, 2712],
  "wiki-checker": ["wiki-write", 6377, 6377, 4073, 4073],
  "heartbeat": ["heartbeat", 8298, 8207, 3920, 3920],
  "dreamer": ["dream", 11046, 10850, 5173, 5173],
  // 实测 2026-11-25：同一会话处理同步冲突后，固定场景为 7344 / 2915 字符（不含专用交办工具）。
  "coder": ["code", 7399, 7399, 2915, 2915],
  "reviewer": ["review", 4720, 4720, 2532, 2532],
  "tutor": ["tutor", 4528, 4528, 1954, 1954],
  "brief": ["brief", 8412, 8216, 3828, 3828],
  "curator": ["curate", 5836, 5745, 1821, 1821],
  "triager": ["triage", 5476, 5581, 3074, 3074],
  "distiller": ["digest", 8308, 8413, 3601, 3601],
  "summarizer": ["thread-summary", 2866, 2866, 1851, 1851],
  "memory-reviewer": ["memory-review", 5112, 5112, 2538, 2538],
  "note-reviewer": ["note-review", 4938, 4938, 2750, 2750],
  "memory-organizer": ["memory-organize", 4579, 4684, 2312, 2312],
  "skill-organizer": ["skill-organize", 3808, 3913, 2579, 2579],
  // 实测 2026-12-02：事项收尾改按整理结果判断（依据是引用的原件行，整理有误时修订）之后。
  "item-keeper": ["item-settle", 6567, 6476, 2938, 2938],
  "coach": ["profile-review", 6499, 6664, 1704, 1704],
  "front-desk": ["front", 1345, 1345, 941, 941],
  "gatekeeper": ["guest", 3328, 3328, 2313, 2313],
  "guest": ["guest", 3907, 3907, 2003, 2003],
  "review-business": ["review", 4830, 4830, 2256, 2256],
  "review-arch": ["review", 4812, 4812, 2238, 2238],
  "review-style": ["review", 4973, 4973, 2785, 2785],
  "review-history": ["review", 4644, 4644, 2070, 2070],
  "review-simplify": ["review", 5577, 5577, 3389, 3389],
  // 实测：共同说明加了“什么算评审问题”、负责人接受前先核对触发前提之后。
  "review-lead": ["review", 6977, 6977, 4403, 4403],
  "replay-judge": ["replay-judge", 3480, 3480, 2465, 2465],
  // 实测 2026-12-01：评测集的评判（逐条判要点、两份比较两种任务）。
  "eval-judge": ["eval-judge", 3582, 3582, 2567, 2567],
  "kb-scout": ["kb-scout", 4781, 4781, 2728, 2728],
  "req-splitter": ["req-split", 6003, 6003, 3429, 3429],
  "business-analyst": ["code", 5341, 5341, 2767, 2767],
  "designer": ["design", 5890, 5890, 3200, 3200],
  "mention-triage": ["mention", 3669, 3669, 2654, 2654],
  // 实测 2026-12-02：人物卡以共享画像为准、可用 update_profile 记角色和在做的事之后。
  "work-state": ["work-state", 7092, 7092, 4496, 4496],
  "listen-coach": ["listen-coach", 6101, 6206, 3044, 3044],
  // 实测 2026-11-28：夜里复查改成回扫（分件、两种新标注、类型、查数记录），再加分几次做完的事怎么判之后。
  "outcome-reviewer": ["outcome-review", 6010, 6010, 3822, 3822],
  // 实测：首句、短要点和改写对照，加上 text 原样发出、evidence 分条之后，MCP 为 4871 字符，无工具为 2297。
  // 实测 2026-12-01：加了“有人找本人”时的 point、连贯的 evidence 和 owner 的 options 之后，为 5308 / 2734。
  "first-look": ["first-look", 5308, 5308, 2734, 2734],
};

function checkBudget(prep: PreparedRun, measuredSize: number, role: RoleName) {
  const largest = Object.entries(prep.parts).filter(([name]) => name !== "lessonCount").sort((a, b) => b[1] - a[1]).slice(0, 3);
  const target = measuredSize + 64;
  expect.soft(prep.system.length, JSON.stringify({ role, scene: prep.scene, access: prep.capabilities.omemAccess, target, largest })).toBeLessThanOrEqual(target);
}

it("bounds standing instructions for a fixed space, skill library and four lessons", () => {
  const app = testApp();
  app.baseUrl = "http://127.0.0.1:1";
  createSpace(app, { id: "project-a", name: "项目 A" });
  seedBuiltinSkills(app, process.cwd());
  const lessons = "- 偏好：直接回答。\n- 偏好：日期写全。\n- 偏好：列出依据。\n- 经验：先核对版本。";
  for (const transport of ["acp", "doubao-cli", "doubao"] as const) {
    const profile = agentProfileSchema.parse({ id: "candidate", command: "test", transport });
    app.config.agents.profiles = [profile];
    for (const role of roleNames) {
      const [kind, mcpChat, mcpBackground, noneChat, noneBackground] = measured[role];
      for (const chat of [true, false]) {
        const scene = { chat, kind: chat && kind !== "front" ? "ask" as const : kind, awareness: chat };
        const prep = prepareRun(app, { actor: { role }, profileId: profile.id, spaceId: "project-a", runId: null, lessons, scene, ...(role === "front-desk" ? { investigationTools: FRONT_TOOLS, spaces: null } : {}) });
        revokeToolToken(prep.token);
        const mcp = chat ? mcpChat : mcpBackground;
        const none = chat ? noneChat : noneBackground;
        checkBudget(prep, transport === "doubao" ? none : mcp + (transport === "doubao-cli" ? 39 : 0), role);
        if (transport === "doubao") {
          expect(prep.system).toContain("## 引用");
          expect(prep.system).not.toContain('omem_help("');
        }
      }
    }
  }
  app.db.close();
});

it("bounds the HTTP instructions for each cloud role including every allowed tool", async () => {
  const { confirmProbe, probeCloud } = await import("../src/agents/cloud-probe.ts");
  const app = testApp();
  app.baseUrl = "http://127.0.0.1:1";
  app.config.webUrl = "https://8.8.8.8";
  const cfg = app.config.agents.cloudTools;
  cfg.backends = ["doubao"];
  cfg.tools = ["search", "read_source", "read_page", "read_item"];
  cfg.credentialIn = "message";
  const probe = await probeCloud(app, "doubao", async (_app, _p, req) => {
    const nonce = req.prompt.match(/challenge\/([\w-]+)/)![1];
    return { text: fakeCloudReceipt(app, nonce, "header"), agent: "test", stopReason: "end_turn" };
  });
  confirmProbe(app, "doubao", probe.id);
  // 实测 2026-11-25：补充部分推送的说明后，助手的 HTTP 指令为 1796 / 1698 字符。
  const http = { assistant: [1796, 1698], gatekeeper: [2328, 2328], summarizer: [1866, 1866], "replay-judge": [2457, 2457], "mention-triage": [2257, 2257] } as const;
  for (const role of Object.keys(http) as (keyof typeof http)[]) {
    for (const chat of [true, false]) {
      const scene = { chat, kind: chat ? "ask" as const : measured[role][0], awareness: chat };
      const prepare = () => prepareRun(app, { actor: { role }, profileId: "doubao", spaceId: "personal", runId: "budget", scene });
      cfg.enabled = false;
      const off = prepare();
      expect(off.capabilities.omemAccess).toBe("none");
      cfg.enabled = true;
      const on = prepare();
      expect(on.capabilities.omemAccess).toBe("http");
      expect(on.system).toContain("## 云端工具");
      expect(on.parts.common - off.parts.common).toBeLessThan(400);
      checkBudget(on, http[role][chat ? 0 : 1], role);
      revokeToolToken(off.token);
      revokeToolToken(on.token);
    }
  }
  const prep = prepareRun(app, {
    actor: { spec: { ...agentSpecSchema.parse({ name: "demo", description: "核对材料", tools: ["search", "stage_report", "attach_artifact"] }),
      prompt: "## 检索\n<!-- tools: search -->\n用 search 找材料。\n\n## 交阶段\n<!-- tools: stage_report -->\n用 stage_report 交结论。\n\n## 交附件\n<!-- tools: search attach_artifact -->\n用 attach_artifact 交附件。\n" } },
    profileId: "doubao", spaceId: "personal", runId: "budget", scene: { chat: false, kind: "flow-stage" },
  });
  expect(prep.system).toContain("用 search 找材料");
  expect(prep.system).not.toMatch(/stage_report|attach_artifact|omem_call|omem_help/);
  revokeToolToken(prep.token);
  app.db.close();
});
