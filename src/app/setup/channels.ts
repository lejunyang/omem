import { join } from "node:path";
import { checkbox, confirm, input, number, password, select } from "@inquirer/prompts";
import type { App } from "../../core/app.ts";
import type { Config } from "../../core/config.ts";
import { run } from "../../core/db.ts";
import { ensureDefaultSchedules } from "../../kernel/runs/scheduler.ts";
import { larkCliInteractive, larkCliText, larkCliWithInput, OWNER_LOGIN_DOMAINS } from "../../adapters/channels/lark/lark-cli.ts";
import { checkLarkApp, knownLarkApps, larkAppSecret, larkCliState, registerLarkBot, saveLarkSecret, type LarkAppCredentials, type LarkCliState } from "../../adapters/channels/lark/lark-setup.ts";
import { out } from "./output.ts";

// ---- channels -------------------------------------------------------------

/** Show the device-flow link and a terminal QR code. */
function showQr(url: string, expiresIn: number) {
  out(`\n  用飞书扫码，或在浏览器打开（${Math.round(expiresIn / 60)} 分钟内有效）：\n  ${url}\n`);
  const qr = larkCliText(["auth", "qrcode", url, "--ascii"]);
  if (qr) out(qr.replace(/^/gm, "  "));
  out("  在飞书里确认应用和权限后这里会自动继续…");
}

/**
 * The bot: find what is already here (omem's own saved app, lark-cli's app),
 * then bind one or create a new one through the official SDK's scan-to-authorize
 * flow, which also grants the permissions, events and card callback omem needs.
 */
async function setupLarkBot(config: Config, home: string, cli: LarkCliState) {
  const cfg = config.lark;
  const apps = await knownLarkApps(home, cfg.appId);
  if (apps.length) {
    out("  这台电脑上已有的飞书应用：");
    for (const a of apps) out(`    ${a.appId}${a.name ? ` · ${a.name}` : ""}  ${a.source === "lark-cli" ? "（lark-cli 正在用）" : a.hasSecret ? "（omem 已保存凭据）" : "（omem 配置过，凭据不在本机）"}${a.appId === cfg.appId ? " ← 当前" : ""}`);
  }
  const choices = [
    ...apps.map((a) => ({
      value: `app:${a.appId}`,
      name: a.hasSecret ? `继续用 ${a.appId}${a.name ? `（${a.name}）` : ""}` : `绑定 ${a.appId}${a.name ? `（${a.name}）` : ""}：扫码授权`,
      description: a.hasSecret ? "校验凭据和权限；需要时再扫码补齐权限" : "在飞书里确认后，omem 拿到这个应用的凭据并补齐所需权限、事件和卡片回调",
    })),
    { value: "new", name: "创建新的机器人：扫码", description: "飞书里一步建好应用，开启机器人、长连接事件和卡片回调，并授予所需权限" },
    { value: "other", name: "绑定其他已有应用：输入 App ID 后扫码" },
    { value: "manual", name: "手动填 App Secret（不推荐）", description: "权限、事件和长连接需要你自己在开放平台配置" },
    { value: "keep", name: "保持不变" },
  ];
  const current = cfg.appId && larkAppSecret(home, cfg.appId, cfg.appSecretEnv) ? `app:${cfg.appId}` : apps[0] ? `app:${apps[0].appId}` : "new";
  const pick = await select({ message: "飞书机器人用哪个应用", choices, default: current });
  if (pick === "keep") return;

  let creds: LarkAppCredentials | null = null;
  let appId = pick.startsWith("app:") ? pick.slice(4) : undefined;
  const saved = appId ? larkAppSecret(home, appId, cfg.appSecretEnv) : undefined;
  if (pick === "manual") {
    appId = (await input({ message: "App ID（cli_ 开头）", validate: (v) => /^cli_[A-Za-z0-9]+$/.test(v) || "格式是 cli_xxx" })).trim();
    const secret = await password({ message: "App Secret", mask: "*" });
    creds = { appId, appSecret: secret.trim() };
  } else if (saved && appId) creds = { appId, appSecret: saved };
  else {
    if (pick === "other") appId = (await input({ message: "App ID（cli_ 开头）", validate: (v) => /^cli_[A-Za-z0-9]+$/.test(v) || "格式是 cli_xxx" })).trim();
    const name = pick === "new" ? await input({ message: "机器人名称", default: cli.user?.name ? `${cli.user.name}的 omem 助理` : "omem 助理" }) : undefined;
    creds = await registerLarkBot({ appId, name, onQr: showQr });
  }

  let check = await checkLarkApp(creds.appId, creds.appSecret);
  if (check.error) throw new Error(check.error);
  // Permissions missing on an app we already hold: offer one scan to add them.
  if (check.missingScopes.length && pick !== "manual") {
    out(`  这个应用还缺权限：${check.missingScopes.join("、")}`);
    if (await confirm({ message: "扫码补齐权限、事件和卡片回调？", default: true })) {
      creds = { ...creds, ...(await registerLarkBot({ appId: creds.appId, onQr: showQr })) };
      check = await checkLarkApp(creds.appId, creds.appSecret);
    }
  }
  saveLarkSecret(home, { ...creds, name: check.botName });
  cfg.appId = creds.appId;
  // open_id is per app: the scanner's id from the flow, or lark-cli's login when it uses this same app.
  const owner = creds.ownerOpenId ?? (cli.appId === creds.appId ? cli.user?.openId : undefined);
  if (owner && owner !== cfg.ownerOpenId) {
    if (!cfg.ownerOpenId || (await confirm({ message: `把 ${owner} 设为本人（只有本人能指挥机器人）？`, default: true }))) cfg.ownerOpenId = owner;
  } else if (!owner && cfg.ownerOpenId && cfg.appId !== appId) cfg.ownerOpenId = undefined; // ids from another app do not apply
  out(`  ✓ 机器人「${check.botName ?? creds.appId}」已绑定，凭据保存在 ${join(home, "secrets", "lark.json")}（只有你能读），配置里只记 App ID。`);
  if (check.missingScopes.length) out(`  仍缺权限：${check.missingScopes.join("、")}。可在飞书开放平台申请，或重新运行 omem setup 扫码补齐。`);
  if (!cfg.ownerOpenId) out("  还不知道你的 open_id：服务启动后私聊机器人一句，它会告诉你怎么绑定。");
  out("  事件走 SDK 长连接，不需要公网地址；企业租户里新权限可能要管理员审批后才生效。");
}

/** More bots beside the main one, each answered by one Agent profile (lark.bots, lark-bots.ts). */
async function setupMoreLarkBots(app: App) {
  const cfg = app.config.lark;
  if (cfg.bots.length) out(`  其他机器人：${cfg.bots.map((b) => `${b.id}（${b.agent}${b.enabled ? "" : "，已停用"}）`).join("、")}；回答者在网页设置 → 渠道里改`);
  while (await confirm({ message: "添加机器人：再绑定一个飞书机器人，由某个 Agent 档案回答？", default: false })) {
    const { listAgentSpecs } = await import("../../kernel/agent/prompt/specs.ts");
    const agent = await select({
      message: "由谁回答",
      choices: [{ value: "assistant", name: "主助手角色（独立的会话）" }, ...listAgentSpecs(app).map((s) => ({ value: s.name, name: s.name, description: s.description }))],
    });
    const id = (await input({
      message: "机器人 id（配置里用，小写字母、数字、连字符）",
      default: agent === "assistant" ? "assistant-2" : agent.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "bot",
      validate: (v) => (/^[a-z0-9][a-z0-9-]{0,31}$/.test(v.trim()) && !cfg.bots.some((b) => b.id === v.trim())) || "小写字母、数字和连字符，不能和已有的重复",
    })).trim();
    const name = await input({ message: "机器人名称（群里 @ 它用的名字）", default: agent === "assistant" ? "omem 助理 2" : agent });
    const creds = await registerLarkBot({ name, onQr: showQr });
    const check = await checkLarkApp(creds.appId, creds.appSecret);
    if (check.error) {
      out(`  没有添加：${check.error}`);
      continue;
    }
    saveLarkSecret(app.home, { ...creds, name: check.botName });
    cfg.bots.push({ id, appId: creds.appId, agent, enabled: true, ...(creds.ownerOpenId ? { ownerOpenId: creds.ownerOpenId } : {}) });
    out(`  ✓ 机器人「${check.botName ?? creds.appId}」已添加，由 ${agent} 回答。把它拉进群后 @ 它，或私聊它；重启服务后生效。`);
    if (!creds.ownerOpenId) out("  扫码没有带回你的 open_id：服务启动后私聊它一句，它会告诉你填什么。");
  }
}

export async function setupChannelsSection(app: App) {
  const config = app.config;
  const home = app.home;
  const cli = await larkCliState();
  const userLine = cli.user ? `${cli.user.ok ? "✓" : "✗"} 个人登录 ${cli.user.name ?? ""}${cli.user.ok ? "" : `（${cli.user.message ?? "未登录"}）`}` : "· 个人未登录";
  out(`\n飞书：lark-cli ${cli.appId ? `应用 ${cli.appId}` : "还没配置应用"} · ${userLine}；机器人 ${config.lark.appId ? `${config.lark.appId}${larkAppSecret(home, config.lark.appId, config.lark.appSecretEnv) ? "" : "（缺凭据）"}` : "未绑定"}`);
  const which = await checkbox({
    message: "要接入的渠道",
    choices: [
      { value: "lark", name: "飞书机器人（私聊指挥、群聊/话题会话、通知）", checked: config.lark.enabled },
      { value: "telegram", name: "Telegram 机器人（私聊、群、论坛话题）", checked: config.telegram.enabled },
      { value: "onebot", name: "QQ / 微信（OneBot v11 桥，如 NapCat、LLOneBot）", checked: config.onebot.enabled },
    ],
  });
  config.lark.enabled = which.includes("lark");
  config.telegram.enabled = which.includes("telegram");
  config.onebot.enabled = which.includes("onebot");
  if (config.lark.enabled) {
    try {
      await setupLarkBot(config, home, cli);
    } catch (e) {
      if ((e as Error).name === "ExitPromptError") throw e;
      out(`  飞书机器人没有绑定成功：${(e as Error).message}`);
    }
    try {
      await setupMoreLarkBots(app);
    } catch (e) {
      if ((e as Error).name === "ExitPromptError") throw e;
      out(`  机器人没有添加成功：${(e as Error).message}`);
    }
  }
  // Reading the owner's own Feishu through lark-cli (separate from the bot, read-only).
  const cap = config.lark.capture;
  const mode = await select({
    message: "读取你自己的飞书（lark-cli 个人登录，只读，从不以你的身份发消息）",
    choices: [
      { value: "all", name: "所有有新消息的会话（群和私聊）", description: "增量拉取，附件和文档链接一并处理；可在配置里 exclude 掉不想要的群" },
      { value: "subscribed", name: "只读订阅的会话 + @我 的消息", description: "在网页设置 → 采集里勾选会话" },
      { value: "off", name: "不读" },
    ],
    default: cap.mode,
  });
  cap.mode = mode as typeof cap.mode;
  if (mode !== "off") {
    cap.calendar = await confirm({ message: "同时读取日程（前一天到未来一周）？", default: cap.calendar });
    cap.minutes = await confirm({ message: "同时读取妙记（总结、待办、逐字稿）？", default: cap.minutes });
    cap.attachments = await confirm({ message: "下载消息里的图片和文件并入库？", default: cap.attachments });
    cap.docs = await confirm({ message: "把消息里链接的飞书文档读成材料（图片、画板、视频存到本地）？", default: cap.docs });
    if (cap.docs) {
      cap.docMediaMaxMB = (await number({ message: "文档里的视频和附件多大以内下载（MB）", default: cap.docMediaMaxMB, min: 0 })) ?? cap.docMediaMaxMB;
      cap.docLinkDepth = (await number({ message: "文档里链接的其他文档往下读几层（0 不读）", default: cap.docLinkDepth, min: 0, max: 5 })) ?? cap.docLinkDepth;
    }
    await ensurePersonalLogin(app, cli);
  }
  if (config.telegram.enabled) {
    config.telegram.ownerChatId = (await input({ message: "你的 Telegram 用户 id（留空则私聊机器人时告诉你）", default: config.telegram.ownerChatId ?? "" })) || undefined;
    out(`  Bot token 放在环境变量 ${config.telegram.tokenEnv}。群里用 @机器人 或回复它；论坛群的每个话题各自是一个会话。`);
  }
  if (config.onebot.enabled) {
    config.onebot.url = await input({ message: "OneBot 正向 WebSocket 地址", default: config.onebot.url ?? "ws://127.0.0.1:3001" });
    config.onebot.name = await input({ message: "显示名（QQ / 微信）", default: config.onebot.name });
    config.onebot.ownerUserId = (await input({ message: "你的账号 id（留空则私聊时告诉你）", default: config.onebot.ownerUserId ?? "" })) || undefined;
  }
  return true;
}

/** Personal capture needs lark-cli logged in as the owner; set it up here instead of sending the user to another command. */
async function ensurePersonalLogin(app: App, cli: LarkCliState) {
  const { config, home } = app;
  if (cli.user?.ok) {
    out(`  ✓ lark-cli 已登录为 ${cli.user.name ?? cli.user.openId}。`);
  } else {
    if (!cli.appId) {
      // lark-cli has no app: reuse the bot app (its user permissions were requested in the same scan).
      const appId = config.lark.appId;
      const secret = appId ? larkAppSecret(home, appId, config.lark.appSecretEnv) : undefined;
      if (!appId || !secret || !(await confirm({ message: `lark-cli 还没有应用，用机器人应用 ${appId} 给它？（否则会让你另建一个）`, default: true }))) {
        out("  先给 lark-cli 配一个应用：");
        if (larkCliInteractive(["config", "init", "--new"]) !== 0) return out("  lark-cli 应用没有配好，稍后运行 omem setup 再试。");
      } else {
        if (larkCliWithInput(["config", "init", "--app-id", appId, "--app-secret-stdin", "--brand", "feishu"], secret) !== 0) return out("  lark-cli 应用没有配好，稍后运行 omem setup 再试。");
      }
    }
    if (!(await confirm({ message: cli.user ? "lark-cli 个人登录已失效，现在重新登录？" : "现在登录 lark-cli（扫码，个人身份只读）？", default: true }))) {
      out("  没有个人登录时采集会跳过；之后重新运行 omem setup 即可。");
      return;
    }
    const code = larkCliInteractive(["auth", "login", "--domain", OWNER_LOGIN_DOMAINS]);
    const after = await larkCliState();
    if (code !== 0 || !after.user?.ok) return out(`  登录没有完成${after.user?.message ? `：${after.user.message}` : ""}。`);
    out(`  ✓ 已登录为 ${after.user.name ?? after.user.openId}。`);
    cli = after;
  }
  if (config.lark.appId && cli.appId === config.lark.appId && cli.user?.openId && !config.lark.ownerOpenId) config.lark.ownerOpenId = cli.user.openId;
  if (await confirm({ message: "开启定时采集（每 10 分钟）？", default: true })) {
    ensureDefaultSchedules(app);
    run(app.db, "update schedules set enabled = 1 where id = 'lark-poll'");
  }
}
