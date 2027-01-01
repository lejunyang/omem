import { fakeCloudReceipt } from "../../fake-cloud-probe.ts";
import { expect, it } from "vitest";
import { createSpace } from "../../../src/core/spaces.ts";
import { agentProfileSchema, roleNames, type RoleName } from "../../../src/core/config.ts";
import type { RunKind } from "../../../src/kernel/agent/run/runs.ts";
import { FRONT_TOOLS } from "../../../src/loops/chat/front-desk.ts";
import { DIRECT_ALL } from "../../../src/agents/tool-help.ts";
import { prepareRun, type PreparedRun } from "../../../src/kernel/agent/run/runner.ts";
import { seedBuiltinSkills } from "../../../src/kernel/agent/prompt/specs.ts";
import { revokeToolToken } from "../../../src/agents/tools.ts";
import { agentSpecSchema } from "../../../src/kernel/agent/prompt/specs.ts";
import { itemRoleTools } from "../../../src/context/items/item-role.ts";
import { testApp } from "../../helpers.ts";

// 实测 2026-12-02：对话场景（和能给别人发消息的运行）的“环境”多一行“本人”对外怎么称呼（53 字）；前台另加 use_owner_login 一节。
// Measurements with the fixed fixture below. The shell bridge preamble is 39 characters
// longer than MCP's. Allow each measurement up to 64 extra characters across all five blocks.
// Re-measured affected roles after integrating quiet outcomes, change receipts and the new role sections.
// 实测 2026-12-05：记忆首句后加适用范围，仅更新带 memory-write 段落的角色。
// 实测 2026-12-31：对话按目录与用途检索，页链改为可读路径。更新助手、Wiki 规划和写作的对话值。
const measured: Record<RoleName, [kind: RunKind, mcpChat: number, mcpBackground: number, noneChat: number, noneBackground: number]> = {
  // 实测 2026-11-28：加了“确认跑偏后先停下这一轮再发话”之后。
  // 实测 2026-12-05：加了“本人只看得到 askOwner 里的问题”一句之后。
supervisor: ["supervise", 5703, 5650, 2612, 2559],
  // 实测 2026-12-01：只挂确定属于在办事项的提交、不问本人之后。
"commit-claim": ["commit-claim", 4527, 4579, 2125, 2072],
  // The item-follow role now classifies actual next steps and records their completion conditions.
  // 实测 2026-12-02：输入分整理结果和原始行两节、整理说错了先读材料再修订之后。
  // 实测 2026-12-03：item-keeper 并进来以后（共同的“怎么读材料”、对着本人和团队在做的事判断），item-follow 场景。
  // 实测 2026-12-07：同一个群的几件事项合在一轮跟进（“也跟着……的其他事项”一句）之后。
  // 实测 2026-12-24：加了“本人在写的文档、他自己会安排的事不交步骤”一条之后。
"item-follow": ["item-follow", 4630, 6765, 2228, 4273],
  // 实测：加上三种下一步的分法，以及本人自己做的阶段由对账认结果之后。
"flow-reconcile": ["flow-reconcile", 6349, 6296, 3669, 3616],
  // Mid-round branch sync: the assistant passes `sync` and waits on the round, the coder calls sync_branch.
  // 情境 became 持续跟进的规则: the assistant's note on save_situation says what to call it with the owner.
  // 实测 2026-11-25：中途交付和编码补充的说明已计入。
  // main 的预算已计入长期 AI 规则和查数结果的存放约定。MCP 对话另含长任务跟进工具说明。
  // 实测 2026-11-29：技能目录每行不再带文件路径之后（11 个内置技能，少约 1,800 字）。
  // 主助手的 MCP 对话含本人浏览器的站点边界及等待审批后结果的说明。
  // 实测 2026-12-01：自动建事项要写 follow / my_step（共同说明），简报对着变短的“今天”卡写，item-keeper 加“到期前看一眼”，work-state 自己归线之后。
  // 实测 2026-12-01：助手自己提炼的技能保存就生效（共同说明一句，dreamer 的第 6、6a 条）之后：assistant、heartbeat、dreamer、listen-coach。
  // 实测：合入 say 和按任务形状分头做的说明后，MCP 对话为 20736 字符。
  // 实测 2026-12-02：浏览器一节写明扩展没连上或用不着本人登录时改用 desktop-control（aad）之后，MCP 对话为 20940。
  // 实测 2026-12-03：下一步按钮改成先附、再写正文（共同说明）之后，后台场景为 19592。
  // 实测 2026-12-02：后台任务（agent）有 lark_send_file 时加“做出的文件自己发、交办方看不到你的 /tmp”一节之后，后台 MCP 为 19644。
  // 实测 2026-12-03：有飞书会话的运行带 request_command_approval，共同说明多一节“群里批命令”之后，后台 MCP 为 19753。
  // 实测 2026-12-04：共同说明的经验写法加了机制、适用症状和归属空间。
  // 实测 2026-12-04：查法提名、复盘对话、按调用编号读运行合并之后（共同部分和工具说明）。
  // 实测 2026-12-04：加了“发现缺的或过时的就提名”（nominate_distill 进了主助手）之后。
  // 实测 2026-12-07：流程阶段交给指定的人（`by` / `gate: { person }`、ask_member_progress 不写人、“交给你的那一段”）之后。
  // 实测 2026-12-23：加了“受理需求”一句（怎么受理在 propose_request 的工具说明里）之后，MCP 对话为 22179。
  // 实测 2026-12-24：接手一节写明工作文件直接写、值不值得问由宿主判断，加了用户说“别再问”时怎么加题之后。
  // 实测 2026-12-25：很少用到的做法移进说明页、按节名读，写记忆和提问只留要点之后。
  // 实测 2026-12-26：技能目录多了 report-charts 一行（画数据图）之后，listen-coach 同。
  // 实测 2026-12-26：加了“某个仓库的代码该怎么写，写成那个仓库的约定”一条之后。
"assistant": ["agent", 14850, 13198, 1668, 1517],
// 实测 2026-12-19：researcher、dreamer 和 distiller 增加 nominate_distill，带上共同的提名说明。
"researcher": ["agent", 9646, 9593, 1902, 1849],
  // 实测 2026-11-29：新页面放进目录、参照知识库层级的一条之后。
  // 实测 2026-11-30：四档改成对着“这个空间收什么”来定之后（ingest、triager）。
  // 实测 2026-12-02：整理改交整理结果（record_findings，带 whole_chat）、加“群和人的画像”一节之后。
  // 实测 2026-12-03：整理时一起判断归属（classify_source、list_spaces，共同说明“判断材料归哪个空间”和角色的“归属待判断的材料”）之后，
  // 这里按全部工具量；一批里没有待判断的材料时这两个工具不给，两节不出现（下面单独量）。
  // 同日：画像一节改成照抄任务里的 subject、works_on 带事项、同一方面修订不并排、记错过的别再犯之后再量。
  // 实测 2026-12-05：去掉 forget、加 nominate_distill 和“发现缺的或过时的就提名”之后。
  // 实测 2026-12-07：一份材料替几个人读（“这次整理也替下面这些人读”一句）之后。
  // 实测 2026-12-19：缺知识页时改成提名（“提名一页”“把路径写进提名”）之后。
"ingest": ["ingest", 13968, 13824, 6086, 6033],
  // 实测 2026-11-29：加了成员个人空间里的文档怎么归（member / allowed / stay）之后。
  // 实测 2026-12-02：旁证多了群画像（chatProfile）之后。
  // 实测 2026-12-03：判断标准移进共同说明（和整理共用一段），角色只写交到这里的是哪几种之后。
"archivist": ["archive", 5193, 5140, 2807, 2754],
  // 实测 2026-11-28：加了“优先是倾向、只用别用才写规则”之后。
"ai-policy-writer": ["ai-policy-draft", 3026, 2973, 2011, 1958],
"archive-rule-writer": ["archive-rule-draft", 3159, 3106, 2144, 2091],
  // 实测 2026-11-29：目录名用页面标题的语言、参照知识库层级之后（wiki-organizer 同）。
  // 实测 2026-12-02：聊天材料先看群画像和整理结果、按引用读那几行之后（wiki-planner、wiki-writer）。
// 实测 2026-12-05：问法、适用范围与写作角色的 add_asks；只更新受影响角色。
"wiki-planner": ["wiki-plan", 6373, 6239, 4097, 4044],
"wiki-writer": ["wiki-write", 6532, 6391, 4133, 4080],
"wiki-linter": ["wiki-lint", 5145, 5197, 2627, 2574],
"wiki-organizer": ["wiki-organize", 4646, 4698, 2765, 2712],
  // 实测 2026-12-23：加了“没有用的段落”（offtopic）一条之后。
"wiki-checker": ["wiki-write", 6685, 6632, 4289, 4236],
  // 实测 2026-12-23：新角色，判断一页该不该单独成页。
"wiki-gate": ["wiki-gate", 3991, 3938, 2232, 2179],
  // 实测 2026-12-02：事项通知按 need（decide / act / result / fyi）写、交 did 之后。
  // 实测 2026-12-03：加“对着本人和团队在做的事判断、聊天只读标出的新行”一段之后。
"heartbeat": ["heartbeat", 8565, 8421, 4166, 4113],
"dreamer": ["dream", 11864, 11615, 5269, 5216],
  // 实测 2026-11-25：同一会话处理同步冲突后，固定场景为 7344 / 2915 字符（不含专用交办工具）。
  // 实测 2026-12-10：加了“界面规范”一节（交之前跑 uidesign_lint，交付时宿主也查）之后。
"coder": ["code", 7768, 7715, 3119, 3066],
"reviewer": ["review", 4773, 4720, 2585, 2532],
"tutor": ["tutor", 4581, 4528, 2007, 1954],
"brief": ["brief", 8465, 8216, 3881, 3828],
"curator": ["curate", 5889, 5745, 1874, 1821],
"triager": ["triage", 5596, 5648, 3127, 3074],
"distiller": ["digest", 9098, 9150, 3654, 3601],
"summarizer": ["thread-summary", 2919, 2866, 1904, 1851],
// 实测 2026-12-05：复核后可给真实记忆补问法，提案不补。
"memory-reviewer": ["memory-review", 5410, 5357, 2812, 2759],
"note-reviewer": ["note-review", 4991, 4938, 2803, 2750],
"memory-organizer": ["memory-organize", 4632, 4684, 2365, 2312],
"skill-organizer": ["skill-organize", 3861, 3913, 2632, 2579],
"coach": ["profile-review", 6890, 7002, 1757, 1704],
"front-desk": ["front", 1593, 1593, 994, 994],
"pair-scout": ["pair-scout", 4412, 4359, 1814, 1761],
// 实测：五项清单角色只读核对，和帮查共用进展工具。
"pair-checker": ["pair-check", 4603, 4550, 2005, 1952],
// 实测：只读进展角色，使用已算好的信号，不带写入说明。
"pair-watcher": ["pair-watch", 4745, 4692, 2147, 2094],
"gatekeeper": ["guest", 3381, 3328, 2366, 2313],
"guest": ["guest", 3960, 3907, 2056, 2003],
"review-business": ["review", 4883, 4830, 2309, 2256],
"review-arch": ["review", 4865, 4812, 2291, 2238],
  // 实测 2026-12-10：加“不要求 amend、变基已有提交”一条之后。
"review-style": ["review", 5037, 4984, 2842, 2789],
"review-history": ["review", 4697, 4644, 2123, 2070],
"review-simplify": ["review", 5630, 5577, 3442, 3389],
  // 实测：共同说明加了“什么算评审问题”、负责人接受前先核对触发前提之后。
  // 实测 2026-12-10：加“不要求 amend、变基已有提交”一条之后。
  // 实测 2026-12-26：加了“违反仓库约定的要改”和“助手补充的条件不是本人的要求”之后。
"review-lead": ["review", 7253, 7200, 4682, 4629],
"replay-judge": ["replay-judge", 3533, 3480, 2518, 2465],
  // 实测 2026-12-01：评测集的评判（逐条判要点、两份比较两种任务）。
  // 实测 2026-12-04：整段会话题判第几轮查到之后。
  // 实测 2026-12-24：加了“判检索结果”（检索评测逐条给候选打 0 到 3 分）之后。
"eval-author": ["eval-author", 3010, 2957, 1980, 1927],
"eval-judge": ["eval-judge", 4273, 4220, 3251, 3198],
"kb-scout": ["kb-scout", 4834, 4781, 2781, 2728],
"req-splitter": ["req-split", 6056, 6003, 3482, 3429],
"coding-environment": ["code", 3085, 3032, 2055, 2002],
  // 实测 2027-01-01：新角色，写代码导读。
"coding-tour": ["coding-tour", 5234, 5181, 2660, 2607],
"business-analyst": ["code", 5394, 5341, 2820, 2767],
"tech-designer": ["design", 5943, 5890, 3253, 3200],
  // 实测 2026-12-02：本人刚在这个会话里说过话（“N 分钟前”）不选 handle、草稿多半没用上的同类不选 handle 之后。
"mention-triage": ["mention", 3833, 3780, 2818, 2765],
  // 实测 2026-12-02：人物卡以共享画像为准、可用 update_profile 记角色和在做的事之后。
  // 实测 2026-12-03：一个人只有一份画像（卡里的角色迁成共享画像）、本人的共享画像、补缺画像的群，多了 read_profile / read_findings 之后。
"work-state": ["work-state", 7432, 7379, 4836, 4783],
"listen-coach": ["listen-coach", 6231, 6283, 3097, 3044],
"intake-meeting-check": ["intake-meeting-check", 3930, 3877, 1749, 1696],
  // 实测 2026-12-07：新角色，同一个群几个人的关注一次分诊（只有 listen_triage）。
"listen-triage": ["listen-triage", 3072, 3019, 2050, 1997],
  // 实测 2026-11-28：夜里复查改成回扫（分件、两种新标注、类型、查数记录），再加分几次做完的事怎么判之后。
  // 实测 2026-12-04：补了按实际调用提名查法的说明。
  // 实测 2026-12-04：提名前先找现成的、写 target 和 detail 草稿，查数记录不再自动提名之后。
"outcome-reviewer": ["outcome-review", 7241, 6851, 4709, 4656],
  // 实测 2026-12-04：新角色，核查口径线索。
"distill-scout": ["distill-scout", 5328, 4938, 2796, 2743],
  // 实测 2026-12-05：新角色，核查以前写的工作文件。
"file-scout": ["file-scout", 5775, 5385, 2840, 2787],
  // 实测：补问法仅授予读取页面、材料和 add_asks。
  // 实测 2026-12-05：判库里缺之前要求搜索全部可读空间。
"miss-scout": ["miss-scout", 5333, 5280, 2398, 2345],
"asks-writer": ["asks-backfill", 3957, 3904, 1762, 1709],
  // 实测：首句、短要点和改写对照，加上 text 原样发出、evidence 分条之后，MCP 为 4871 字符，无工具为 2297。
  // 实测 2026-12-01：加了“有人找本人”时的 point、连贯的 evidence 和 owner 的 options 之后，为 5308 / 2734。
  // 实测 2026-12-02：answered 的 text 怎么写（短、不带内部编号、不替本人做主）之后。
// 实测 2026-12-05：整理标签页只给交结果工具。
"tab-organizer": ["tab-plan", 2614, 2561, 1896, 1843],
"first-look": ["first-look", 5512, 5459, 2916, 2863],
};

// The item role's other kind of run (收尾 and 到期前看一眼; items/item-role.ts gives it settle_items, not note_item_change).
// 实测 2026-12-03：item-keeper 并进 item-follow 之后，item-settle 场景只带“怎么读材料”“收尾”“到期前看一眼”三节。
const itemSettle: [mcpChat: number, mcpBackground: number, noneChat: number, noneBackground: number] = [0, 6918, 0, 3381];

function checkBudget(prep: PreparedRun, measuredSize: number, role: RoleName) {
  const largest = Object.entries(prep.parts).filter(([name]) => name !== "lessonCount").sort((a, b) => b[1] - a[1]).slice(0, 3);
  const target = measuredSize + 64;
  expect.soft(prep.system.length, JSON.stringify({ role, scene: prep.scene, access: prep.capabilities.omemAccess, target, largest })).toBeLessThanOrEqual(target);
}

it("bounds standing instructions for a fixed space, skill library and four lessons", async () => {
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  await createSpace(app, { id: "project-a", name: "项目 A" });
  seedBuiltinSkills(app, process.cwd());
  const lessons = "- 偏好：直接回答。\n- 偏好：日期写全。\n- 偏好：列出依据。\n- 经验：先核对版本。";
  for (const transport of ["acp", "doubao-cli", "doubao"] as const) {
    const profile = agentProfileSchema.parse({ id: "candidate", command: "test", transport });
    app.config.agents.profiles = [profile];
    for (const role of roleNames) {
      const [kind, mcpChat, mcpBackground, noneChat, noneBackground] = measured[role];
      for (const chat of [true, false]) {
        const scene = { chat, kind: chat && kind !== "front" ? "ask" as const : kind, awareness: chat };
        const prep = await prepareRun(app, { actor: { role }, profileId: profile.id, spaceId: "project-a", runId: null, lessons, scene, ...(role === "front-desk" ? { investigationTools: FRONT_TOOLS, spaces: null } : {}), ...(role === "tab-organizer" ? { investigationTools: ["submit_tab_plan"] } : {}), ...(role === "item-follow" ? itemRoleTools(kind) : {}) });
        await revokeToolToken(prep.token);
        const mcp = chat ? mcpChat : mcpBackground;
        const none = chat ? noneChat : noneBackground;
        checkBudget(prep, transport === "doubao" ? none : mcp + (transport === "doubao-cli" ? 39 : 0), role);
        if (role === "item-follow" && !chat) {
          const settle = await prepareRun(app, { actor: { role }, profileId: profile.id, spaceId: "project-a", runId: null, lessons, scene: { chat: false, kind: "item-settle" }, ...itemRoleTools("item-settle") });
          await revokeToolToken(settle.token);
          checkBudget(settle, transport === "doubao" ? itemSettle[3] : itemSettle[1] + (transport === "doubao-cli" ? 39 : 0), role);
          expect(settle.system).toContain("## 收尾：这件事办完没有");
          expect(settle.system).not.toContain("## 有新动静");
          expect(prep.system).toContain("## 有新动静");
          expect(prep.system).not.toContain("## 到期前看一眼");
        }
        if (transport === "doubao") {
          expect(prep.system).toContain("## 引用");
          expect(prep.system).not.toContain('omem_help("');
        }
      }
    }
    // A 整理 batch with nothing waiting to be judged runs without classify_source and list_spaces (agents/jobs.ts): the standing instructions stay as they were.
    if (transport !== "doubao") {
      const prep = await prepareRun(app, { actor: { role: "ingest" }, profileId: profile.id, spaceId: "project-a", runId: null, lessons, scene: { chat: false, kind: "ingest" }, denyTools: ["classify_source", "list_spaces"] });
      await revokeToolToken(prep.token);
      expect(prep.system).not.toContain("判断材料归哪个空间");
      checkBudget(prep, 12434 + (transport === "doubao-cli" ? 39 : 0), "ingest");
      // With them, every tool of a 整理 run is still listed directly (tool-help.ts DIRECT_ALL), none behind omem_call.
      const judging = await prepareRun(app, { actor: { role: "ingest" }, profileId: profile.id, spaceId: "project-a", runId: null, lessons, scene: { chat: false, kind: "ingest" } });
      await revokeToolToken(judging.token);
      expect(judging.tools.size).toBeLessThanOrEqual(DIRECT_ALL);
    }
  }
  app.db.close();
  // About 500 prepared runs: some 16 s alone on SQLite and 23 s on PostgreSQL, past the default 20 s under load.
}, 60_000);

it("bounds the HTTP instructions for each cloud role including every allowed tool", async () => {
  const { confirmProbe, probeCloud } = await import("../../../src/kernel/agent/backends/cloud-probe.ts");
  const app = await testApp();
  app.baseUrl = "http://127.0.0.1:1";
  app.config.webUrl = "https://8.8.8.8";
  const cfg = app.config.agents.cloudTools;
  cfg.backends = ["doubao"];
  cfg.tools = ["search", "read_source", "read_page", "read_item"];
  cfg.credentialIn = "message";
  const probe = await probeCloud(app, "doubao", async (_app, _p, req) => {
    const nonce = req.prompt.match(/challenge\/([\w-]+)/)![1];
    return { text: fakeCloudReceipt(app, nonce, "header"), agent: "test", stopReason: "end_turn" };
  }, "owner");
  await confirmProbe(app, "doubao", probe.id, "owner");
  // 实测 2026-11-25：补充部分推送的说明后，助手的 HTTP 指令为 1796 / 1698 字符。
  // 实测 2026-12-31：有只读 search 时也会按资料用途选择入口。
  const http = { assistant: [2092, 1872], gatekeeper: [2381, 2328], summarizer: [1919, 1866], "replay-judge": [2510, 2457], "mention-triage": [2310, 2257] } as const;
  for (const role of Object.keys(http) as (keyof typeof http)[]) {
    for (const chat of [true, false]) {
      const scene = { chat, kind: chat ? "ask" as const : measured[role][0], awareness: chat };
      const prepare = () => prepareRun(app, { actor: { role }, profileId: "doubao", spaceId: "personal", runId: "budget", scene });
      cfg.enabled = false;
      const off = await prepare();
      expect(off.capabilities.omemAccess).toBe("none");
      cfg.enabled = true;
      const on = await prepare();
      expect(on.capabilities.omemAccess).toBe("http");
      expect(on.system).toContain("## 云端工具");
      expect(on.parts.common - off.parts.common).toBeLessThan(400);
      checkBudget(on, http[role][chat ? 0 : 1], role);
      await revokeToolToken(off.token);
      await revokeToolToken(on.token);
    }
  }
  const prep = await prepareRun(app, {
    actor: { spec: { ...agentSpecSchema.parse({ name: "demo", description: "核对材料", tools: ["search", "stage_report", "attach_artifact"] }),
      prompt: "## 检索\n<!-- tools: search -->\n用 search 找材料。\n\n## 交阶段\n<!-- tools: stage_report -->\n用 stage_report 交结论。\n\n## 交附件\n<!-- tools: search attach_artifact -->\n用 attach_artifact 交附件。\n" } },
    profileId: "doubao", spaceId: "personal", runId: "budget", scene: { chat: false, kind: "flow-stage" },
  });
  expect(prep.system).toContain("用 search 找材料");
  expect(prep.system).not.toMatch(/stage_report|attach_artifact|omem_call|omem_help/);
  await revokeToolToken(prep.token);
  app.db.close();
});
