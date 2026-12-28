import { z } from "zod";
import { moduleDef } from "../../../kernel/tools/registry.ts";
import { OWNER, scopeFor } from "../../../core/users.ts";
import { HttpError } from "../../../core/util.ts";
import { runUser } from "../../../kernel/agent/run/runs.ts";
import { delegateSpace, inScope, space, writeSpace } from "../../../kernel/tools/scope.ts";
import { isOwner, requireDelegateRun, requirePerm } from "../../../kernel/identity/permissions.ts";
import { theirWords } from "../../../kernel/tools/turn.ts";
import { assertBranchSyncIdle } from "../branch/code-round-sync.ts";
import { findSpace, updateSpace } from "../../../core/spaces.ts";
import { readCodeGit, codeGitActionSchema, actCodeGit } from "../branch/code-git.ts";
import { withGitApproval } from "../branch/delegation-remote.ts";
import { deliveryAccess, deliveryWork, receiver } from "./delivery-access.ts";
import { lessonInput, proposeLesson } from "../code-lessons.ts";

export function registerCodeWorkspaceTools() {
  moduleDef("coding")({
    name: "apply_code_run", readsOwnerData: true,
    description: "本人明确要求确认 / 推送 / 合入时用。本人要先推上去验证、之后还要接着改时传 keep_going：只把工作分支推到 origin，交办和工作区留着，之后的修改接着提交在同一分支。工作分支上的交办：可先压缩成一个提交（squash_message），把每个仓库的工作分支推到 origin 的同名分支并设为上游（本人只要推其中几个仓库时传 spaces，其余不动），然后归还工作区，分支保留；远端有本地没有的提交时拒绝，本人同意覆盖才传 force。这次改动之前开始的旧交办：把改动应用到原目标分支的工作区（未提交的修改），之后可用 code_git_action 提交。",
    write: true,
    schema: z.object({
      run_id: z.string(),
      squash_message: z.string().max(10000).optional().describe("本人要求压缩成一个提交时传：压缩后的提交信息"),
      force: z.boolean().optional().describe("本人同意覆盖远端分支时才传（按上次拉取的远端状态带 lease）"),
      keep_going: z.boolean().optional().describe("只推送、不结束交办：本人要先验证推上去的版本，之后还要改"),
      checkpoint: z.number().int().positive().optional().describe("本人明确要求推送已交的某批时，和 keep_going 一起传这个中途交付检查点编号"),
      spaces: z.array(z.string()).optional().describe("交办改了几个仓库、本人只要推其中一部分时传：要推送的仓库空间 id；没列的仓库不压缩、不推送，分支原样保留"),
    }),
    handler: async (ctx, a) => {
      const work = await deliveryWork(ctx, a.run_id);
      const wait = await deliveryAccess(ctx, work, "apply_code_run", a);
      if (wait) return wait;
      if (a.checkpoint !== undefined && !a.keep_going) throw new HttpError(400, "推送中途检查点时要传 keep_going=true");
      if (a.keep_going) {
        if (a.spaces) throw new HttpError(400, "只推一部分仓库要在确认时用，不能和 keep_going 一起传");
        if (a.squash_message) throw new HttpError(400, "接着改的交办不能压缩：压缩会改写之后还要接着提交的分支");
        const t = await import("../tasks/code-tasks.ts");
        const { deliverWork } = await import("../code-loop.ts");
        const rootId = await t.workRootOf(ctx.app, a.run_id);
        if (rootId !== work.first.id) throw new HttpError(403, "交办已变化，请重新核对");
        const res = await withGitApproval(!work.member || ctx.accountGrant === "apply_code_run", () => deliverWork(ctx.app, rootId, { force: a.force, checkpoint: a.checkpoint }));
        const lines = [...res.pushed.map((p) => `- ${p.space}：${p.branch} 推到 origin（${p.head.slice(0, 8)}）${p.forced ? "，覆盖了远端" : ""}`), ...res.notes.map((n) => `- ${n}`)];
        const paused = (await t.workState(ctx.app, await t.workRootOf(ctx.app, a.run_id))).paused;
        return `已推送，交办没有结束：\n${lines.join("\n") || "- 没有要推送的分支"}\n之后的修改提交在同一分支上，要再推送就再调用一次；全部改完后照常确认。${paused ? "\n交办现在暂停着：本人验证后要接着改（或给了新的问题），用 continue_code_run。" : ""}`;
      }
      const { applyCodeRun } = await import("../code.ts");
      const res = await withGitApproval(!work.member || ctx.accountGrant === "apply_code_run", () => applyCodeRun(ctx.app, a.run_id, { squash: a.squash_message?.trim() || undefined, force: a.force, spaces: a.spaces })) as Awaited<ReturnType<typeof applyCodeRun>> & { pushed?: { space: string; branch: string; forced?: boolean }[]; notes?: string[] };
      if (res.pushed) return `已确认运行 ${a.run_id}：\n${[...res.pushed.map((p) => `- ${p.space}：推送 ${p.branch} 到 origin${p.forced ? "（覆盖了远端）" : ""}`), ...(res.notes ?? []).map((n) => `- ${n}`)].join("\n")}\n工作区已归还，分支保留。`;
      return `已把运行 ${a.run_id} 的改动应用到原目标分支（未提交）：\n${res.targets.map(t => `- ${t.space} · ${t.branch ?? "指定版本"}：${t.path}`).join("\n")}\n可在网页填写提交信息，或在本人要求后先 code_git_status 再 code_git_action 提交或推送。编码用的 worktree 已删除，接收工作区保留。`;
    },
  });

  moduleDef("coding")({
    name: "name_work_branch",
    description: "主编码给本轮在指定仓库自动分配的临时分支命名。宿主和成员私有 Git 同步改名，已有分支不能覆盖。",
    write: true,
    schema: z.object({ space: z.string(), name: z.string().min(1).max(200) }),
    handler: async (ctx, a) => {
      await inScope(ctx, a.space, "工作分支");
      if (ctx.role !== "coder" || !ctx.runId || await runUser(ctx.app, ctx.runId) !== ctx.userId)
        throw new HttpError(403, "只有本轮主编码可以命名工作分支");
      await assertBranchSyncIdle(ctx.app, ctx.runId);
      return JSON.stringify(await (await import("../branch/code-branch.ts")).nameCodingBranch(ctx.app, ctx.runId, a.space, a.name));
    },
  });

  moduleDef("coding")({
    name: "code_branch", readsOwnerData: true,
    description:
      "交办工作分支上的操作（发起人要求时用；进行中的交办先等这一轮结束）：status 列出每个仓库的工作分支、切出点、提交、推送状态和检出位置；rename 改分支名；checkout_main 把仓库目录切到这条分支（目录要干净），之后每轮的提交会快进到那里，本人可以在仓库目录直接运行验证；squash 把分支压缩成一个提交。把另一个分支合并（或变基）进来用 continue_code_run 的 sync（不写 task 就只做同步）；确认推送用 apply_code_run。",
    write: true,
    schema: z.object({
      run_id: z.string(),
      action: z.enum(["status", "rename", "checkout_main", "squash"]),
      space: z.string().optional().describe("仓库空间 id；交办只有一个仓库时可不传（status 不用传）"),
      name: z.string().max(200).optional().describe("rename：新分支名"),
      message: z.string().max(10000).optional().describe("squash：压缩后的提交信息"),
    }),
    handler: async (ctx, a) => {
      const work = await deliveryWork(ctx, a.run_id);
      const { repos } = work;
      const m = await import("../branch/code-branch.ts");
      if (a.action === "status") {
        const rows = await m.branchStatus(ctx.app, a.run_id);
        return JSON.stringify(work.member ? rows.map(({ root, checkedOut, workspace, login, ...row }) => row) : rows);
      }
      const wait = await deliveryAccess(ctx, work, "code_branch", a);
      if (wait) return wait;
      const sp = a.space ?? (repos.length === 1 ? repos[0] : null);
      if (!sp) throw new HttpError(400, `这次交办有几个仓库（${repos.join("、")}），传 space`);
      if (a.action === "rename") return JSON.stringify(await m.renameWorkBranch(ctx.app, a.run_id, sp, a.name ?? ""));
      if (a.action === "checkout_main") return JSON.stringify(await m.checkoutInMain(ctx.app, a.run_id, sp));
      return JSON.stringify(await m.squashWorkBranch(ctx.app, a.run_id, sp, a.message ?? ""));
    },
  });

  moduleDef("coding")({
    name: "clean_code_runs",
    description:
      "本人要求清理交办留下的东西时用：丢弃没应用的交办（删掉它的工作区；复用工作区和仓库主目录会重置回去，改动不再保留）、删掉已应用交办的接收工作区（receivers: true，里面没提交的改动一起删掉）、删掉已经没有对应交办的遗留工作区。进行中的交办不动（先 stop_code_run）。先不带 confirm 调一次，把清单（每项的交办、仓库、目录、改了几个文件）给本人看；本人同意后带 confirm: true 和要清理的 run_ids 再调，只处理这些。",
    write: true,
    schema: z.object({
      space: z.string().optional().describe("只看这个仓库空间"),
      run_ids: z.array(z.string()).optional().describe("只看或只清理这些交办（任一轮的运行 id）；confirm 时必填"),
      receivers: z.boolean().optional().describe("也列出 / 删掉已应用交办的接收工作区（runs/<id>/applied 下的）"),
      confirm: z.boolean().optional().describe("本人看过清单并同意后才传 true"),
    }),
    handler: async (ctx, a) => {
      if (a.confirm && !a.run_ids?.length) throw new HttpError(400, "confirm 时要传 run_ids：先不带 confirm 列出清单，本人同意哪些就传哪些");
      const spaces = a.space ? [await space(ctx, a.space)] : ctx.spaces;
      const { cleanupCandidates, cleanItems } = await import("../code-cleanup.ts");
      const userId = ctx.userId !== OWNER ? ctx.userId : null;
      const found = await cleanupCandidates(ctx.app, { userId, spaces: spaces ? new Set(spaces) : null, runIds: a.run_ids, receivers: a.receivers });
      for (const s of new Set(found.items.map((i) => i.space))) {
        await requirePerm(ctx.app, ctx.userId, "code.delegate", s);
        await inScope(ctx, s, "代码");
      }
      const label = { discard: "没应用的交办", receiver: "已应用交办的接收工作区", stray: "遗留工作区" } as const;
      const list = found.items.map((i) => `- [${label[i.kind]}] ${i.run} · ${i.title} · ${i.space}${i.branch ? `（${i.branch}）` : ""}\n  ${i.path} · ${i.changed ? `改了 ${i.changed} 个文件` : "没有改动"}`).join("\n");
      const busy = found.running.length ? `\n进行中、没有列入：${found.running.map((r) => `${r.run}（${r.title}）`).join("、")}` : "";
      if (!a.confirm) return found.items.length ? `可以清理的（还没动）：\n${list}${busy}\n\n本人同意后带 confirm: true 和 run_ids 再调。${a.receivers ? "" : "已应用交办的接收工作区没有列出，要一起看传 receivers: true。"}` : `没有可清理的交办工作区。${busy}`;
      const res = await cleanItems(ctx.app, found.items);
      return `已清理：\n${res.done.map((d) => `- ${d}`).join("\n") || "（无）"}${res.failed.length ? `\n没能清理：\n${res.failed.map((f) => `- ${f}`).join("\n")}` : ""}${busy}`;
    },
  });

  moduleDef("coding")({
    name: "set_code_workspaces",
    description:
      "本人要求时设置仓库空间交办用的准备命令（在新工作区或锁文件变了时运行，如 pnpm install；不设时先识别仓库规范和专用管理器，再看清单与锁文件，传 none 表示不准备），并列出 omem 自建工作区的状态。工作区的个数和借还由 omem 自动管，不用设。",
    write: true,
    schema: z.object({
      space: z.string().describe("仓库空间 id"),
      setup_command: z.string().optional().describe("准备依赖的命令；传空字符串恢复自动，传 none 不准备"),
    }),
    handler: async (ctx, a) => {
      // The command runs on this machine for everyone's delegations: the global permission, like choosing a directory.
      await requirePerm(ctx.app, ctx.userId, "code.delegate");
      const id = await writeSpace(ctx, a.space);
      const s = (await findSpace(ctx.app, id))!;
      if (s.kind !== "repo" || !s.rootPath) throw new HttpError(400, `空间 ${id} 不是关联了目录的仓库空间`);
      const st = { ...s.settings } as Record<string, unknown>;
      if (a.setup_command !== undefined) st.setupCommand = a.setup_command.trim() || undefined;
      const next = await updateSpace(ctx.app, id, { settings: st });
      const { listWorkspaces, setupCommandFor } = await import("../branch/workspaces.ts");
      const state = { free: "空闲", leased: "借出", invalid: "不能用", dirty: "有上次留下的改动，下次借出时清掉" } as const;
      const slots = listWorkspaces(ctx.app, next).map((w) => `- ${w.path}：${state[w.state]}${w.run ? `（${w.run}）` : ""}${w.reason && w.state === "invalid" ? `，${w.reason}` : ""}`);
      const automatic = !String(next.settings.setupCommand ?? "").trim();
      const { readProject } = await import("../environment/project.ts");
      const fallback = setupCommandFor(next, next.rootPath!);
      const command = automatic && readProject(next.rootPath!, "", fallback).inspect ? "交办时按项目说明识别" : fallback;
      return `${id} 的准备命令：${command ?? "不准备"}${(next.settings as { setupCommand?: string }).setupCommand ? "" : "（自动）"}。\n${slots.join("\n") || "（还没有建工作区，第一次交办时建）"}`;
    },
  });

  moduleDef("coding")({
    name: "code_git_status", readsOwnerData: true,
    description: "读取已应用编码运行的接收工作区 Git 状态、已暂存 diff、未暂存文件、提交/推送记录。按 run_id 和仓库 space 定位，不接受任意目录。远端领先/落后数来自本地缓存，不会 fetch。提交只包含暂存区；先检查这些内容，再用返回的 state 调用 code_git_action。",
    schema: z.object({ run_id: z.string(), space: z.string() }),
    handler: async (ctx, a) => {
      const work = await deliveryWork(ctx, a.run_id);
      receiver(ctx, work, a.space);
      const status = await readCodeGit(ctx.app, a.run_id, a.space);
      return JSON.stringify(work.member ? { ...status, path: undefined } : status);
    },
  });

  moduleDef("coding")({
    name: "code_git_action", readsOwnerData: true,
    description: "本人明确要求后，提交已应用工作区的暂存修改（commit）、提交并推送（commit_push），或仅推送已有提交（push）。须先 code_git_status 检查并传 expected_state；commit 需 message。不自动暂存，不拉取；默认推送到 origin 的原目标分支（包含分支上尚未推送的提交），branch 可推到别的分支（如新建一个合并请求用的分支）；force 只在本人明确同意时用（变基后远端分叉），按上次拉取的远端状态做 lease 保护。多仓库逐个操作；推送失败保留已完成的提交，刷新状态后用 push 重试。返回 ok/error，不能把失败说成成功。",
    write: true,
    schema: codeGitActionSchema.extend({ run_id: z.string() }),
    handler: async (ctx, a) => {
      const work = await deliveryWork(ctx, a.run_id);
      const wait = await deliveryAccess(ctx, work, "code_git_action", a);
      if (wait) return wait;
      return JSON.stringify(await withGitApproval(!work.member || ctx.accountGrant === "code_git_action", () =>
        actCodeGit(ctx.app, a.run_id, a, work.member ? ctx.userId : ctx.runId ? `agent:${ctx.runId}` : ctx.actor)));
    },
  });

  moduleDef("coding")({
    name: "code_ci",
    description: "推送之后的 CI（宿主在交办推送后自动盯，结果也写在交办的运行事件和 read_run 里）。按 run_id（交办的任一轮）或 space + branch 定位。action：status 看现在的状态、各项检查和失败摘要；recheck 马上再查一次（没盯上的推送开始盯）；stop 不再盯；fix 失败后再交回去修一轮（交办开着就加修改项，已确认推送就在同一分支发起修复交办）。fix 和 stop 只在本人要求，或你负责跟进这次交办时用。",
    write: true,
    schema: z.object({
      action: z.enum(["status", "recheck", "stop", "fix"]),
      run_id: z.string().optional().describe("交办的运行 id（任一轮都行）"),
      space: z.string().optional().describe("仓库空间 id；不给 run_id 时和 branch 一起用"),
      branch: z.string().max(200).optional(),
      watch_id: z.string().optional().describe("只处理这一条（status 列出的 ci 开头的 id）"),
    }),
    handler: async (ctx, a) => {
      const m = await import("../checks/code-ci.ts");
      const user = ctx.userId;
      const target = a.run_id ? { runId: a.run_id.replace(/^run:/, "") } : a.space && a.branch ? { space: await space(ctx, a.space), branch: a.branch } : null;
      if (!target) throw new HttpError(400, "给 run_id，或者 space 和 branch");
      const spaces = await scopeFor(ctx.app, user, ctx.spaces);
      if (target.runId) await requireDelegateRun(ctx.app, user, target.runId);
      else await requirePerm(ctx.app, user, "code.delegate", target.space);
      if (a.action === "status") {
        const list = await m.ciWatchesFor(ctx.app, user, target, spaces);
        return list.length ? list.map(m.describeWatch).join("\n") : "没有盯过这里推送后的 CI（仓库的远端没有可用的 CI 提供者、没推送过，或者 CI 设置关着）。推送过的可以用 action=recheck 开始盯。";
      }
      const res = await m.ciAction(ctx.app, user, target, a.action, spaces, a.watch_id);
      return [res.text, ...res.watches.slice(-6).map(m.describeWatch)].join("\n");
    },
  });
}

export function registerCodeReviewTaskTools() {
  moduleDef("coding")({
    name: "code_workspace",
    description:
      "代码不在你这台机器上时，经它读写检出代码的工作区。评审会话只能读：list、read、grep，git=diff（这次的改动，path 只看一个文件或目录）和 git=log，不用填 run_id。设备的外部 Agent 用它在自己 delegate_code 交办的编码里写代码：action：brief（任务、事项材料、工作分支、本人允许运行的命令、各轮状态）、list（文件）、read（path，from 起 400 行）、grep（pattern 正则，path 限定目录）、write（path + content 整个文件）、edit（path + old + new，old 要唯一，或 replace_all）、delete、run（command 写允许的命令名，args 追加参数如测试文件；最多等 wait 秒，没跑完用 output 取）、output（job）、git（git=status / diff / log / commit + message；merge + ref 把另一条分支合并进来，冲突留在文件里由你改好再 commit，merge-abort 放弃）、import（from_run：把另一次没应用的交办保存的改动导入工作区，先 merge 它基于的提交）、finish（summary：改了什么、怎么验证、还差什么；这台机器提交剩下的改动、运行检查命令，再按 review 交给评审：peer 你自己评审，here 这台机器的评审 Agent）、attach（path + caption：把工作区里的截图、录屏、报告目录交给这次交办，本人在页面上看；run 的命令写到 $OMEM_ARTIFACTS 的文件也会自动收下）。几个仓库时 path 写成 仓库空间id/路径。",
    schema: z.object({
      run_id: z.string().optional().describe("delegate_code 返回的运行 id（之后各轮的 id 也可以）；评审会话里不填"),
      action: z.enum(["brief", "list", "read", "grep", "write", "edit", "delete", "run", "output", "git", "import", "finish", "attach"]),
      caption: z.string().max(500).optional().describe("attach：一句话说明这份截图、录屏或报告"),
      from_run: z.string().max(80).optional().describe("import：要接过来的另一次（没应用的）交办的运行 id"),
      path: z.string().max(500).optional(),
      from: z.number().int().min(0).optional().describe("read 从第几行；list / git diff 的分页位置"),
      content: z.string().optional(),
      old: z.string().optional(),
      new: z.string().optional(),
      replace_all: z.boolean().optional(),
      pattern: z.string().max(500).optional(),
      command: z.string().max(60).optional(),
      args: z.array(z.string().max(300)).max(30).optional(),
      wait: z.number().int().min(0).max(100).optional().describe("run / output 最多等几秒（默认 90）"),
      job: z.string().max(80).optional(),
      git: z.enum(["status", "diff", "log", "commit", "merge", "merge-abort"]).optional(),
      ref: z.string().max(200).optional().describe("git=merge 时要合并进来的分支"),
      message: z.string().max(2000).optional(),
      summary: z.string().max(8000).optional(),
      review: z.enum(["peer", "here"]).optional().describe("finish 后谁评审，默认 peer（你自己）"),
    }),
    handler: async (ctx, a) => {
      if (ctx.awayReview) return (await import("../branch/tree-read.ts")).readForReview(ctx.app, ctx.runId, a);
      if (!ctx.peer) throw new HttpError(400, "code_workspace 只给不在这台机器上的 Agent 用；这台机器的编码和评审 Agent 直接在工作区里读写");
      if (!a.run_id) throw new HttpError(400, "要带 run_id：delegate_code 返回的运行 id");
      const { peerWorkspace } = await import("../peer-code.ts");
      return peerWorkspace(ctx.app, a.run_id, ctx.peer.caller, a);
    },
  });

  moduleDef("coding")({
    name: "review_task",
    description: "设备的外部 Agent 用：取自己用 review_branch 发起的分支评审的材料——需求、检查结果、改动统计、各评审项的要求和提交方式（part=brief，默认）；完整 diff 用 part=diff 按 offset 分页取。评审还在准备时会说明，稍后再取。",
    schema: z.object({
      run_id: z.string().describe("review_branch 返回的运行 id"),
      part: z.enum(["brief", "diff"]).optional(),
      offset: z.number().int().min(0).optional().describe("part=diff 时从第几个字开始（上一段末尾给出）"),
    }),
    handler: async (ctx, a) => {
      if (!ctx.peer) throw new HttpError(400, "review_task 只给设备的外部 Agent 用；这台机器上的评审项在自己的会话里拿到材料");
      const { peerReviewTask } = await import("../review/review-chain.ts");
      return peerReviewTask(ctx.app, a.run_id, ctx.peer.caller, { part: a.part, offset: a.offset, model: ctx.model });
    },
  });

  moduleDef("coding")({
    name: "propose_repo_lesson",
    description: "给一个代码仓库写一条约定：代码该怎么写、不许怎么写。启用后在这个仓库每次编码和评审都带上（记忆只按相近程度挑几条，不一定带到）。本人这一轮提的写法要求：带 owner_request（他的原话），当场启用。评审里反复采纳的同类问题：带 findings，两次不同交办的依据才自动启用。能机械检查才给无标志的正则源码 pattern 和逗号分隔的 paths glob。本人关闭过的，只有他自己再提才重新启用。",
    write: true,
    schema: lessonInput.extend({
      space: z.string().min(1).describe("代码仓库空间 id"),
      owner_request: z.string().trim().min(1).max(2000).optional().describe("本人这一轮要求以后都这么写或别这么写的原话，照抄一句；只说这一处怎么改的不算，改那一处就行"),
      same_as: z.string().trim().min(1).max(80).optional().describe("已有约定里说的是同一件事的那一条的编号；都不是填 none。不填时，仓库已有约定就先列出来给你对照，不写入"),
      findings: z.array(z.number().int().positive()).max(30).optional().describe("作为依据的评审问题编号"),
      note: z.string().max(500).optional(),
    }),
    handler: async (ctx, a) => {
      const target = await delegateSpace(ctx, a.space);
      const allowed = await scopeFor(ctx.app, ctx.userId, ctx.writable ?? ctx.spaces);
      if (allowed && !allowed.includes(target)) throw new HttpError(403, "本次不能修改该仓库空间");
      const { owner_request, same_as, ...lesson } = a;
      if (owner_request && !(await theirWords(ctx, "turn"))(owner_request)) throw new HttpError(400, "owner_request 要照抄本人这一轮说过的一句话；不是他这一轮说的就不要填，先记成待启用");
      // A repository's conventions are the owner's to set (as on the page, kernel/identity/routes.ts): a member's word is a proposal.
      const said = await isOwner(ctx.app, ctx.userId) ? owner_request : undefined;
      const { evidence, ...result } = await proposeLesson(ctx.app, said ? "owner" : ctx.spec ?? ctx.role ?? ctx.agentProfile ?? "assistant", { ...lesson, space: target, runId: ctx.runId, sameAs: same_as, said });
      // Whose words and which work it came from stay on the owner's page.
      return JSON.stringify({ ...result, evidence: evidence.length });
    },
  });
}
