import { seqMap, seqSome } from "../../../../core/seq.ts";
import { def as coreDef, moduleDef } from "../../../../kernel/tools/registry.ts";
import { z } from "zod";
import { one, all, withinTx } from "../../../../core/db.ts";
import { writeSpace, space, runThread } from "../../../../kernel/tools/scope.ts";
import { requireMembershipSpace } from "../../../../core/users.ts";
import { isToolOwner } from "../../../../kernel/identity/tools.ts";
import { ownTurn } from "../../../../kernel/tools/turn.ts";
import { audit, can } from "../../../../kernel/identity/permissions.ts";
import { memberRolePlan, requireMemberAction, requireMemberSpaceGrant } from "../../../../kernel/identity/member-management.ts";
import { HttpError } from "../../../../core/util.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { findSpace } from "../../../../core/spaces.ts";
import { larkConfig } from "../module/config.ts";

const def = moduleDef("lark");

export function registerLarkAdministrationTools() {
  def({
    name: "list_lark_chats",
    write: false,
    description: "列出本人飞书最近活跃的会话，以及哪些已被订阅采集（只读）。用于帮本人挑选要关注的群。",
    schema: z.object({}),
    handler: async (ctx) => {
      const { listLarkChats, getSubscriptions, capturePolicyFor, CHAT_KIND_LABELS, POLICY_LABELS } = await import("../lark-personal.ts");
      const userId = ctx.larkUserId ?? ctx.userId;
      if (!isToolOwner(userId)) {
        const { myChats } = await import("../personal/my-capture.ts");
        const chats = await myChats(ctx.app, userId);
        return chats.map(c => `- ${c.chatId} ${c.name}（${CHAT_KIND_LABELS[c.kind]}，采集：${c.on ? POLICY_LABELS[c.collect.value] : "这类会话未开启"}）`).join("\n") || "（没有会话）";
      }
      const subs = new Map((await getSubscriptions(ctx.app)).map((s) => [s.chatId, s]));
      const chats = await listLarkChats(ctx.app);
      return (
        (await seqMap(chats, async (c) =>
              `- ${c.chatId} ${c.name}（${CHAT_KIND_LABELS[c.kind]}${c.muted ? "，免打扰" : ""}；采集：${POLICY_LABELS[await capturePolicyFor(ctx.app, c, ctx.larkUserId ?? ctx.userId)]}）${subs.has(c.chatId) ? ` 已订阅 → 空间 ${subs.get(c.chatId)!.spaceId}` : ""}`))
          .join("\n") || "（没有会话）"
      );
    },
  });

  def({
    name: "set_lark_backfill", readsOwnerData: true,
    description:
      "回溯飞书会话的历史消息（本人要求查看/整理某些群或私聊更早的记录时用）。成员限自己开启的 1 至 5 个会话，days 为 1 至 31 天，只补消息，不能调速度和补附件。以下是实例采集的用法。chat_ids 是要回溯的会话（先用 list_lark_chats 按本人说的范围挑）；days 往前多少天，0 表示全部，不给就不回溯；后台按远端页令牌推进，按月存成历史材料，图片和附件随消息下载。ingest=true 时消息回溯完成后整理；文档附件先保存，再以 lark-resource-parse 运行独立解析、整理，解析失败不阻塞翻页。files=true 补拉这些会话缺少的原图和原附件；视频封面可选，正文里的外链副本不作为原附件缺失。已提交的批次由后台继续，不必反复交办或重置游标。回溯在独立的后台循环里按 pages_per_minute（所有会话合计每分钟几页，每页 50 条）和 concurrency（同时读几个会话）推进，被限流时自动退避；会话多、本人嫌慢时调大这两个值（设置会保存，对之后的回溯都生效），只调速度时可以不给 chat_ids。返回总体进度。不要自己写脚本用 lark-cli 抓历史：那样绕开去重、游标和空间归属。",
    write: true,
    schema: z.object({
      chat_ids: z.array(z.string()).min(1).max(500).optional(),
      days: z.number().int().min(0).max(3650).optional(),
      ingest: z.boolean().optional(),
      files: z.boolean().optional(),
      pages_per_minute: z.number().int().min(1).max(300).optional().describe("所有会话合计每分钟取几页历史（默认 20）；被限流会自动退避"),
      concurrency: z.number().int().min(1).max(8).optional().describe("同时读几个会话（默认 2）"),
    }),
    handler: async (ctx, a) => {
      const pace = a.pages_per_minute !== undefined || a.concurrency !== undefined;
      if (!isToolOwner(ctx.userId)) {
        if (pace || a.files) throw new HttpError(403, "个人补采不能改全局速度或补拉全局附件");
        return (await import("./member-capture.ts")).backfillMine(ctx, a.chat_ids, a.days, a.ingest);
      }
      if (a.days === undefined && !a.files && !pace) return "要回溯历史给 days，要补拉图片和附件给 files=true，要调速度给 pages_per_minute / concurrency。";
      if ((a.days !== undefined || a.files) && !a.chat_ids?.length) return "回溯或补拉要给 chat_ids。";
      const m = await import("../lark-personal.ts");
      const out: string[] = [];
      if (pace) {
        const { saveConfig } = await import("../../../../core/config.ts");
        const lark = larkConfig(ctx.app);
        const backfill = { ...lark.capture.backfill };
        if (a.pages_per_minute !== undefined) backfill.pagesPerMinute = a.pages_per_minute;
        if (a.concurrency !== undefined) backfill.concurrency = a.concurrency;
        const next = { ...ctx.app.config, lark: { ...lark, capture: { ...lark.capture, backfill } } };
        await saveConfig(next, ctx.app.home);
        Object.assign(ctx.app.config, next);
        const b = larkConfig(ctx.app).capture.backfill;
        out.push(`回溯速度改为每分钟 ${b.pagesPerMinute} 页、同时 ${b.concurrency} 个会话（已保存，立即生效）。`);
      }
      if (a.days !== undefined) {
        for (const id of a.chat_ids!) await m.requestBackfill(ctx.app, id, a.days, !!a.ingest);
        out.push(`已安排 ${a.chat_ids!.length} 个会话回溯${a.days ? `往前 ${a.days} 天` : "全部历史"}${a.ingest ? "，完成后整理" : "（只保存，可检索）"}。`);
      }
      if (a.files) {
        const { fillResourcesInBackground } = await import("../messages/lark-messages.ts");
        const input = ctx.runId ? (await one<{ input: string }>(ctx.app.db, "select input from runs where id = ?", ctx.runId))?.input : undefined;
        const r = await fillResourcesInBackground(ctx.app, a.chat_ids!, input ? (JSON.parse(input) as { conversationId?: string }).conversationId : undefined);
        out.push(r.started ? `开始补拉 ${r.total} 个缺的图片和附件，完成后通知本人。` : `没有补拉：${r.reason}。`);
      }
      await m.startBackfill(ctx.app);
      const o = await m.backfillOverview(ctx.app);
      const perHour = o.pagesPerMinute * 60;
      out.push(
        `总体进度：要回溯 ${o.requested} 个会话，完成 ${o.done}，进行中 ${o.inProgress}，未开始 ${o.notStarted}，出错待重试 ${o.failing}。` +
          `速度每分钟 ${o.pagesPerMinute} 页、同时 ${o.concurrency} 个会话（约 ${perHour} 页/小时）` +
          `${o.backoffSeconds ? `；正在因限流退避 ${o.backoffSeconds} 秒` : ""}${o.running ? "" : "；飞书采集没开时不会推进"}。`,
      );
      if (o.waitingRetry) out.push(`${o.waitingRetry} 个会话出错后在等待重试（间隔从 30 秒翻倍，最长 1 小时）。`);
      if (o.gaveUp.length) out.push(`读不了、不再重试的会话（本人不在群里或没有权限；要重试就重新回溯这些会话）：${o.gaveUp.map((c) => `${c.name}（${c.reason.slice(0, 60)}）`).join("；")}`);
      return out.join("\n");
    },
  });

  def({
    name: "set_lark_capture_policy", readsOwnerData: true,
    description:
      "设置某个飞书会话的采集方式（只在本人要求时用）：ingest 保存并整理成记忆/事项；involved 保存，只在本人发言、被 @ 或参与的话题有新消息时整理；store 只保存可检索、不整理；skip 不采集。default 恢复按会话类型的默认值。",
    write: true,
    schema: z.object({ chat_id: z.string(), policy: z.enum(["ingest", "involved", "store", "skip", "default"]) }),
    handler: async (ctx, a) => {
      const { setCapturePolicy, POLICY_LABELS } = await import("../lark-personal.ts");
      const policy = a.policy === "default" ? null : a.policy;
      if (!isToolOwner(ctx.userId)) return (await import("./member-capture.ts")).setChat(ctx, a.chat_id, policy);
      await setCapturePolicy(ctx.app, a.chat_id, policy);
      return a.policy === "default" ? `会话 ${a.chat_id} 恢复默认采集方式` : `会话 ${a.chat_id} 的采集方式改为：${POLICY_LABELS[a.policy]}`;
    },
  });

  def({
    name: "set_lark_subscription", readsOwnerData: true,
    description: "订阅或取消订阅一个飞书会话的只读采集（新消息会保存为聊天材料并整理）。成员只更改自己的采集，归入团队空间要有对应权限和关联。只在本人要求关注/取消关注某个群时使用。",
    write: true,
    schema: z.object({ chat_id: z.string(), name: z.string(), subscribe: z.boolean(), space: z.string().optional() }),
    handler: async (ctx, a) => {
      if (!isToolOwner(ctx.userId)) return (await import("./member-capture.ts")).setChat(ctx, a.chat_id, a.subscribe ? "ingest" : "skip", a.subscribe ? a.space : undefined);
      const { setSubscribed } = await import("../lark-personal.ts");
      await setSubscribed(ctx.app, { chatId: a.chat_id, name: a.name }, a.subscribe, a.subscribe ? await writeSpace(ctx, a.space) : undefined);
      return a.subscribe ? `已订阅「${a.name}」，采集到空间 ${await space(ctx, a.space)}（需要在定时任务中开启飞书采集）` : `已取消订阅「${a.name}」`;
    },
  });

  coreDef({
    name: "add_users", readsOwnerData: true,
    description:
      "按当前用户自己的要求，把消息里点名（@）的人登记为 omem 的用户。管理成员的人可以按邮箱登记和分配自己能管理的空间，不能替别人改登录身份。实例主人可同步核实的飞书身份。主人可给新老成员指定全局角色和空间角色。要求权限同某人时用 copy_from，连同只读空间一起分配。只要相同全局角色时另传 spaces: []。只在本人自己的消息里要求时用。",
    write: true,
    schema: z.object({
      people: z.array(z.string().min(1).max(100)).min(1).max(20).describe("本人消息里 @ 的名字、邮箱、飞书 open_id，或已有成员的 user:账号ID"),
      role: z.string().trim().min(1).optional().describe("全局角色 ID 或名称，含自定义角色。默认沿用参照成员的角色。无参照或指定 copy_spaces_as 时保留原角色，新人默认 member"),
      copy_from: z.string().trim().min(1).optional().describe("参照成员的 ID、姓名或邮箱。复制全局角色和直接加入的共享空间及角色，不复制个人空间、单独授权或登录身份"),
      copy_spaces_as: z.literal("reader").optional().describe("仅参照共享空间且全部只读时填 reader。不复制全局角色"),
      spaces: z.array(z.object({ space: z.string().min(1), role: z.string().trim().min(1).default("reader") })).max(50).optional().describe("指定空间和空间角色 ID 或名称，默认 reader 只读。传了就只分配这里列的空间，不再从参照成员复制空间，不移除其他空间"),
    }),
    handler: async (ctx, a) => {
      await requireMemberAction(ctx.app, ctx.userId, "manage");
      if (ctx.commandHomeUser === null || !await ownTurn(ctx)) throw new HttpError(403, "登记用户只听本人这轮的要求");
      const identity = isToolOwner(ctx.userId);
      // A colleague's words in the group do not add people or hand out spaces.
      const r = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
      const said = r?.kind === "ask" ? ((r.input.messageIds as string[] | undefined) ?? []) : [];
      if (said.length && (await all<{ asker: string | null }>(ctx.app.db, `select json_extract(meta, '$.asker') asker from messages where id in (${said.map(() => "?").join(",")}) and role = 'user'`, ...said)).every((m) => m.asker))
        throw new HttpError(403, "登记用户只听本人的：这一轮的消息来自群里的同事");
      const plan = await memberRolePlan(ctx.app, ctx.userId, a);
      const spaces = await seqMap(plan.spaces, async (s) => {
        const found = await findSpace(ctx.app, s.space) ?? await one<{ id: string }>(ctx.app.db, "select id from spaces where name = ?", s.space);
        if (!found) throw new HttpError(400, `没有空间「${s.space}」；用 list_spaces 查看`);
        await requireMembershipSpace(ctx.app, found.id);
        await writeSpace(ctx, found.id, "space.manage");
        await requireMemberSpaceGrant(ctx.app, ctx.userId, found.id, s.role);
        return { id: found.id, role: s.role };
      });
      if (new Set(spaces.map(s => s.id)).size !== spaces.length) throw new HttpError(400, "同一空间只能指定一个角色");
      const { addMember, createUser, emailHolder, getUser, identityOwner, linkIdentity, setUserRole, updateUser } = await import("../../../../core/users.ts");
      const { resolveMention } = await import("../identity/lark-people.ts");
      // The chat this turn is in: names are looked up among its members, as an @ would be.
      const conv = await runThread(ctx);
      const ext = conv ? await one<{ external_id: string | null; channel: string }>(ctx.app.db, "select external_id, channel from conversations where id = ?", conv) : undefined;
      const chat = ext?.channel === "lark" ? (ext.external_id ?? "").split("#")[0] || null : null;
      const lines: string[] = [];
      for (const who of a.people) {
        try {
          const account = who.startsWith("user:") ? await getUser(ctx.app, who.slice(5)) : null;
          const p = account ? { name: account.name, userId: "", email: account.email } : await resolveMention(ctx.app, who, chat);
          if ("all" in p) throw new HttpError(400, "不能登记“所有人”");
          let email = p.email;
          if (!email && p.userId.startsWith("ou_")) {
            // The directory's email, when the bot may read it (contact:user.email:readonly).
            try {
              const { larkClient } = await import("../messages/lark-send.ts");
              const res = await larkClient().contact.user.get({ path: { user_id: p.userId }, params: { user_id_type: "open_id" } });
              const u = (res as { data?: { user?: { enterprise_email?: string; email?: string } } }).data?.user;
              email = u?.enterprise_email || u?.email || null;
            } catch { /* no email: they can still log in with Feishu */ }
          }
          const existing = account?.id ?? await identityOwner(ctx.app, "lark", p.userId) ?? (await emailHolder(ctx.app, email))?.id ?? null;
          if (existing) await requireMemberAction(ctx.app, ctx.userId, "manage", existing);
          if (!existing && !identity && !email) throw new HttpError(403, "请提供可核实的登录邮箱，绑定飞书身份需另行核实");
          const saved = await withinTx(ctx.app.db, async () => {
            const user = existing ? await getUser(ctx.app, existing) : await createUser(ctx.app, { name: p.name, email: email ?? null, role: plan.role });
            if (user.kind !== "person" || (plan.role && isToolOwner(user.id))) throw new HttpError(403, "不能为这个账号分配角色");
            if (existing && plan.role && user.role !== plan.role) {
              await setUserRole(ctx.app, user.id, plan.role);
              await audit(ctx.app, ctx.userId, "user.role", user.id, { role: plan.role, source: plan.source, runId: ctx.runId });
            }
            // An account added earlier by email takes the bot's open_id too: they are not a guest from the first message.
            if (identity && p.userId.startsWith("ou_") && !await identityOwner(ctx.app, "lark", p.userId)) await linkIdentity(ctx.app, user.id, "lark", p.userId, { kind: "alias", appId: larkConfig(ctx.app).appId ?? null, display: p.name });
            const { rememberPerson } = await import("../identity/lark-people.ts");
            if (identity && !account) await rememberPerson(ctx.app, p.userId.startsWith("ou_") ? { botOpenId: p.userId, email, name: p.name } : { userId: p.userId, email, name: p.name });
            if (identity && existing && email && !user.email && !await emailHolder(ctx.app, email, user.id)) await updateUser(ctx.app, user.id, { email });
            if (!existing) await audit(ctx.app, ctx.userId, "user.create", user.id, { role: user.role, spaces, source: plan.source, runId: ctx.runId });
            for (const s of spaces) {
              await requireMemberAction(ctx.app, ctx.userId, "manage", user.id);
              await requireMemberSpaceGrant(ctx.app, ctx.userId, s.id, s.role);
              await addMember(ctx.app, s.id, user.id, s.role);
              await audit(ctx.app, ctx.userId, "space.member", s.id, { userId: user.id, role: s.role, source: plan.source, runId: ctx.runId });
            }
            if (a.copy_spaces_as && await seqSome(spaces, s => seqSome(
              ["source.write", "memory.write", "wiki.write", "space.manage"] as const, perm => can(ctx.app, user.id, perm, s.id))))
              throw new HttpError(403, "全局或上级空间角色仍允许写入，无法按只读分配，已取消本次变更");
            return getUser(ctx.app, user.id);
          });
          if (plan.role || spaces.length) await ctx.app.events.emit("member-access", saved.id);
          const assigned = spaces.map(s => `${s.id} ${s.role}（${plan.label(s.role)}）`).join("、");
          const login = identity && !account ? email ? `，${email}` : "，没拿到邮箱，用飞书登录" : "，未改登录身份";
          lines.push(`- ${existing ? "已是用户" : "已登记"} ${saved.name}（${saved.id}${login}）。全局角色 ${plan.label(saved.role)}（${saved.role}）。` +
            (assigned ? "本次分配 " + assigned : "本次未指定共享空间") + (plan.source ? "。未复制单独授权或个人空间" : ""));
        } catch (e) {
          lines.push(`- ${who}：没登记（${(e as Error).message}）`);
        }
      }
      if (plan.globalGrants.length) lines.push("全局角色还授予所有共享空间 " + plan.globalGrants.join("、") + "，单个空间的只读角色不能收窄这些权限。");
      const base = ctx.app.config.webUrl?.trim().replace(/\/+$/, "");
      return `${lines.join("\n")}${base ? `\n登录地址：${base}（用飞书登录）` : ""}${ctx.app.config.auth.enabled ? "" : "\n注意：omem 还没打开多人登录（设置 → 成员），他们现在还登录不了"}`;
    },
  });
}
