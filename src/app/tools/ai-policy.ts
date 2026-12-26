import { dbTurn } from "../../core/db.ts";
import { seqMap } from "../../core/seq.ts";
import { z } from "zod";
import { def } from "../../kernel/tools/registry.ts";
import { proposalArgs, submitPolicyDraft, startPolicyDraft } from "../../kernel/agent/prompt/ai-policy-proposal.ts";
import { OWNER } from "../../core/users.ts";
import { beneficiaryFor } from "../../kernel/identity/run-subjects.ts";
import { HttpError } from "../../core/util.ts";

export function registerAiPolicyTools() {
  def({
    name: "propose_ai_policy",
    description: "有权编辑 AI 设置的人要改长期规则时，传 text 原话交给强组起草。宿主向发起人展示影响，确认后保存。规则起草角色用 draft 提交结构化改动。",
    write: true,
    schema: proposalArgs,
    handler: async (ctx, a) => {
      if (!ctx.userId) throw new HttpError(403, "起草 AI 规则需要发起人");
      if (ctx.role === "ai-policy-writer" && ctx.runId && a.draft && !a.text)
        return "已生成确认卡：" + await submitPolicyDraft(ctx.app, ctx.runId, ctx.userId, a.draft);
      if (ctx.role === "ai-policy-writer" || !a.text || a.draft) throw new HttpError(400, "主助手传 text，强组起草角色传 draft");
      const r = await startPolicyDraft(ctx.app, a.text, ctx.userId, ctx.runId);
      return `已交给强组起草（运行 ${r.id}），生成预览后由发起人确认。`;
    },
  });

  def({
    name: "list_ai_backends",
    description: "列出可用 AI 后端、默认模型、检测到的模型/强度及本人的任务选型偏好。profile 可指定一个后端并检测或刷新。用它核对临时 execution，不改档案默认值。",
    schema: z.object({ profile: z.string().optional(), refresh: z.boolean().optional() }),
    handler: async (ctx, a) => {
      const { listAgentProfiles } = await import("../../kernel/agent/run/runner.ts");
      const { cachedProbe, probeFor, probeProfile, saveProbe } = await import("../../loops/improve/probe.ts");
      const { accountFor, memberBackendAccountView } = await import("../../kernel/agent/accounts/accounts.ts");
      const { accountOf } = await import("../../kernel/agent/sandbox/sandbox.ts");
      // A member logged in to a backend sees their own account's models and quota (agents/accounts.ts).
      const userId = beneficiaryFor(ctx);
      const mine = <P extends import("../../core/config.ts").AgentProfile>(p: P) => accountFor(ctx.app, userId, p);
      const backends = await listAgentProfiles(ctx.app, userId);
      if (a.profile) {
        const p = backends.find((p) => p.id === a.profile);
        if (!p?.installed) throw new HttpError(400, "后端不可用");
        const own = p.transport === "doubao" && userId !== OWNER ? userId : accountOf(await mine(p))?.userId;
        if (p.transport === "doubao" || a.refresh || !await cachedProbe(ctx.app, p.id, own)) { const probe = await probeProfile(await mine(p), ctx.app, userId); if (!probe.error) await saveProbe(ctx.app, p.id, probe, own); else return JSON.stringify({ profile: p.id, error: probe.error, routing: ctx.app.config.agents.routing }); }
      }
      const { backendLimitOf, choosableProfiles, downReason, excludedReason, limitOf, perDayOf, recentStats, usedOf, usedToday, queueReport } = await import("../../kernel/agent/backends/capacity.ts");
      const quota = await import("../../kernel/agent/accounts/quota.ts");
      // Plan limits read in the last 10 minutes are used as they are; older ones are read again (not longer than 15 s).
      const readable = await seqMap((await quota.quotaProfiles(ctx.app)).filter((p) => !a.profile || p.id === a.profile), mine);
      await Promise.race([Promise.all(readable.map((p) => dbTurn(() => quota.refreshQuota(ctx.app, p)))), new Promise((r) => setTimeout(r, 15_000))]);
      const choosable = new Set((await choosableProfiles(ctx.app, userId)).map((p) => p.id));
      const stats = await recentStats(ctx.app);
      // Nightly replay's single-variable comparisons of the last 28 days (replay.ts), n < 3 left out.
      const replayed = await (await import("../../loops/improve/replay.ts")).replayModelEvidence(ctx.app);
      // Load per probed model: in use / limit (0 = the owner excluded it), and the last 7 days.
      const models = async (p: (typeof backends)[number]) => {
        const probe = await probeFor(ctx.app, await mine(p), userId);
        const queues = await queueReport(ctx.app, await mine({ ...p, model: undefined }));
        const names = [...new Set([p.model, ...(probe?.models ?? []), ...queues.map(c => c.model)].filter((m): m is string => !!m))];
        return seqMap(names, async (model) => {
          const q = await mine({ ...p, model });
          const queue = queues.find(c => c.model === model);
          const st = stats.find((s) => s.profile === p.id && s.model === model);
          const rp = replayed.get(`${p.id}|${model}`);
          const off = await excludedReason(ctx.app, q) ?? await downReason(ctx.app, q);
          const perDay = perDayOf(ctx.app, q);
          return { model, ...(queue ? { queue } : {}), used: usedOf(ctx.app, q), limit: limitOf(ctx.app, q), ...(perDay !== undefined ? { today: `${await usedToday(ctx.app, q)}/${perDay}` } : {}), ...(off ? { unavailable: off } : {}), ...(st ? { recent7d: { done: st.done, failed: st.failed, medianMinutes: st.medianMinutes } } : {}), ...(rp?.length ? { replay28d: rp } : {}) };
        });
      };
      const tz = ctx.app.config.timezone;
      return JSON.stringify({
        // Candidates may prefer some hours (off-peak prices, provider queues): the time to compare with.
        now: `${new Intl.DateTimeFormat("zh-CN", { timeZone: tz, dateStyle: "full", timeStyle: "short" }).format(new Date())}（${tz}）`,
        routing: ctx.app.config.agents.routing,
        devices: await (await import("../../context/work/work-device.ts")).workDevices(ctx.app, userId),
        note: "limit 为 0 的模型本人不想自动使用，不要选；带 unavailable 的模型现在用不了（额度用完、到了每天的上限、刚出过故障），也不要选；today 是今天已用/本人设的每天上限。modelNotes 是后端对各模型的说明（可能写着限额）。quota 是账号的套餐额度：windows 里 used 是已用百分比，resetsIn 是多久后重置，perDayLeft 是周额度剩下的平均到距重置的每一天（%/天）；有 avoid 的账号快用完了，同样合适时选别的。soft 为真表示额度用完后仍能用、只是排队靠后；loadOnly 为真的后端不报额度、只有负载；loads 是各模型的负载，loadStale 为真或数值为 null 表示读数过期、负载未知，负载高同样合适时选别的。doubao 没有 omem 工具，只用于把材料原文写进任务的纯调研和写作。只需更多模型空位时，dispatch_work 指定 device 用 borrow；需要对方的仓库、目录或登录时用 remote。devices 只列在线设备的后端空位和仓库空间名称。候选说明里写了时段的，按 now 对照。replay28d 是夜间复盘近 28 天的单变量对比（type 题型，vs 对照的模型，w/t/l 胜/平/负，tokens 上下文峰值之比），样本小，只作参考。",
        backends: await seqMap(backends.filter((p) => p.installed && choosable.has(p.id) && (!a.profile || p.id === a.profile)), async (p) => {
          const probe = await probeFor(ctx.app, await mine(p), userId);
          const q = await quota.quotaView(ctx.app, await mine(p));
          return { id: p.id, name: p.name, memberAccount: await memberBackendAccountView(ctx.app, userId, p), transport: p.transport, tools: p.transport !== "doubao", model: p.model, effort: p.effort, backendLimit: backendLimitOf(ctx.app, p), models: await models(p), queue: await queueReport(ctx.app, await mine({ ...p, model: undefined })), efforts: probe?.effortsByModel ?? probe?.efforts, ...(probe?.modelNotes ? { modelNotes: probe.modelNotes } : {}), ...(q ? { quota: q } : {}) };
        }),
      });
    },
  });
}
