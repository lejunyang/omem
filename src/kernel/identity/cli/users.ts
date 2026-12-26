import { localStamp } from "../../../core/util.ts";
import type { Command } from "commander";
import type { App } from "../../../core/app.ts";

export function userCommands(program: Command, open: () => App | Promise<App>, space: Command) {
  const user = program.command("user").description("用户与身份（omem 默认只有主人；给同事开放时在这里登记）");
  user
    .command("list")
    .description("列出用户、渠道身份和可访问的空间")
    .action(async () => {
      const { listUsers, identitiesOf, accessibleSpaces } = await import("../../../core/users.ts");
      const app = await open();
      for (const u of await listUsers(app))
        console.log(`${u.id.padEnd(14)} ${u.role.padEnd(7)} ${u.name}${u.disabledAt ? "（已停用）" : u.status === "pending" ? "（等待批准）" : ""}\n  身份：${(await identitiesOf(app, u.id)).map((i) => `${i.channel}:${i.external_id}${i.kind === "alias" ? "（渠道）" : ""}`).join(", ") || "（配置中的主人身份）"}\n  空间：${(await accessibleSpaces(app, u.id))?.join(", ") ?? "全部"}`);
    });
  user
    .command("approve <userId>")
    .description("批准用登录建好、正在等待的账号")
    .action(async (userId: string) => {
      const { approveUser } = await import("../login/login.ts");
      const u = await approveUser(await open(), userId);
      console.log(`已批准 ${u.id}（${u.name}）`);
    });
  user
    .command("invite")
    .description("生成邀请链接：用它登录的人直接建好账号（不用批准），只能用一次")
    .option("--space <ids...>", "加入并可读的空间")
    .option("--edit <ids...>", "加入并可写的空间")
    .option("--any", "允许用主要登录方以外的方式登录（企业外的人）")
    .option("--note <text>", "备注，对方登录时能看到")
    .option("--days <n>", "有效天数", "7")
    .action(async (o) => {
      const { createInvite } = await import("../login/login.ts");
      const app = await open();
      const base = app.config.webUrl?.trim().replace(/\/+$/, "");
      if (!base) throw new Error("先填网页地址：omem setup 或 设置 → 设备 → 网页地址");
      const spaces = [...(o.space ?? []).map((space: string) => ({ space, role: "reader" as const })), ...(o.edit ?? []).map((space: string) => ({ space, role: "editor" as const }))];
      const r = await createInvite(app, "owner", { spaces, allowAny: !!o.any, note: o.note, days: Number(o.days) });
      console.log(`${base}/#/login?invite=${r.token}\n（只显示这一次；设置 → 成员 里可以撤销）`);
    });
  user
    .command("add <name>")
    .description("登记一个用户（会建好 personal-<id> 个人空间）；用渠道 id 绑定他在飞书/Telegram/QQ 的身份")
    .option("--id <id>", "用户 id（默认由名称生成）")
    .option("--lark <openId>", "飞书 open_id")
    .option("--telegram <userId>", "Telegram 用户 id")
    .option("--onebot <userId>", "QQ / 微信桥账号")
    .option("--space <ids...>", "可以读的空间")
    .option("--edit <ids...>", "可以写的空间")
    .option("--email <email>", "邮箱：之后谁用这个邮箱来（飞书本企业账号、鉴权插件认出的身份），就对应到这个账号")
    .option("--login-any", "允许用主要登录方以外的方式登录网页（还没有飞书的人）")
    .action(async (name, o) => {
      const { createUser, linkIdentity, addMember, emailHolder, requireMembershipSpace, updateUser } = await import("../../../core/users.ts");
      const app = await open();
      const holder = o.email ? await emailHolder(app, o.email) : null;
      if (holder) throw new Error(`邮箱 ${o.email} 已经在账号 ${holder.name}（${holder.id}）上`);
      for (const space of [...(o.space ?? []), ...(o.edit ?? [])]) await requireMembershipSpace(app, space);
      const u = await createUser(app, { name, id: o.id, email: o.email ?? null });
      if (o.loginAny) await updateUser(app, u.id, { settings: { loginAny: true } });
      for (const [ch, v] of [["lark", o.lark], ["telegram", o.telegram], ["onebot", o.onebot]] as const) if (v) await linkIdentity(app, u.id, ch, String(v));
      for (const sp of o.space ?? []) await addMember(app, sp, u.id, "reader");
      for (const sp of o.edit ?? []) await addMember(app, sp, u.id, "editor");
      console.log(`已登记 ${u.id}（${u.name}${u.email ? `，${u.email}` : ""}），个人空间 personal-${u.id}`);
    });
  user
    .command("link <userId> <channel> <externalId>")
    .description("绑定渠道身份（channel: lark | telegram | onebot）")
    .action(async (userId, channel, externalId) => {
      const { linkIdentity } = await import("../../../core/users.ts");
      await linkIdentity(await open(), userId, channel, externalId);
      console.log("已绑定");
    });
  user
    .command("token <userId> [label]")
    .description("为用户生成 API 令牌（只显示一次）")
    .action(async (userId, label) => {
      const { createApiToken } = await import("../../../core/users.ts");
      console.log(await createApiToken(await open(), userId, label ?? ""));
    });
  user
    .command("tokens [userId]")
    .description("列出 API 令牌（标签、创建与最近使用时间）")
    .action(async (userId?: string) => {
      const { listApiTokens } = await import("../../../core/users.ts");
      for (const t of await listApiTokens(await open(), userId)) console.log(`${t.user_id}  ${t.label || "（无标签）"}  创建 ${localStamp(t.created_at)}  最近使用 ${t.last_used_at ? localStamp(t.last_used_at) : "-"}`);
    });
  user
    .command("revoke <userId> <label>")
    .description("按标签撤销令牌（配对是 peer:<名字>，网页链接是 web）")
    .action(async (userId: string, label: string) => {
      const { revokeApiTokens } = await import("../../../core/users.ts");
      console.log(`已撤销 ${await revokeApiTokens(await open(), userId, label)} 个令牌`);
    });
  space
    .command("share <spaceId> <userId>")
    .description("让用户访问一个空间")
    .option("--edit", "允许写入（记忆、事项、页面）")
    .option("--remove", "取消访问")
    .action(async (spaceId, userId, o) => {
      const { addMember, removeMember } = await import("../../../core/users.ts");
      const app = await open();
      if (o.remove) await removeMember(app, spaceId, userId);
      else await addMember(app, spaceId, userId, o.edit ? "editor" : "reader");
      console.log("已更新");
    });
}
