import { larkConfig } from "./config.ts";
import type { ModuleManifest } from "../../../../kernel/modules/manifest.ts";
import type { Command } from "commander";
import type { App } from "../../../../core/app.ts";
import type { CliRuntime } from "../../../../app/cli/runtime.ts";

export function larkCommands(program: Command, open: () => App | Promise<App>) {
  let runtime: CliRuntime | undefined;
  const runJob: CliRuntime["runJob"] = async (...args) => {
    runtime ??= (await import("../../../../app/cli/runtime.ts")).cliRuntime(program);
    return runtime.runJob(...args);
  };
  const lark = program.command("lark").description("飞书个人采集（只读）：文档")
    .action(async () => { await open(); lark.help({ error: true }); });
  lark
    .command("docs-refresh")
    .description("重新读取已保存的飞书文档：下载图片、画板、视频等素材，读内嵌表格，导入链接的文档")
    .option("--space <id>", "只处理这个空间")
    .option("--limit <n>", "最多处理几篇（最近更新的优先）")
    .action(async (o) => {
      const { scheduleIngest } = await import("../../../../kernel/agent/jobs.ts");
      const app = await open();
      const { refreshLarkDocs } = await import("../docs/lark-docs.ts");
      const r = await refreshLarkDocs(app, { space: o.space, limit: o.limit ? Number(o.limit) : undefined, log: (s) => console.log(s) });
      console.log(`完成 ${r.done}/${r.total}，失败 ${r.failed}；有新内容或新导入 ${r.changed.reduce((n, c) => n + c.ids.length, 0)} 篇`);
      for (const c of r.changed) {
        const done = await runJob(async (a) => await scheduleIngest(a, c.spaceId, c.ids, "飞书文档有新内容或新链接的文档") ?? { runId: "" }, { stream: false });
        console.log((done.output as { summary?: string }).summary ?? "");
      }
    });
  lark
    .command("docs-dedupe")
    .description("合并同一篇飞书文档的 /docx/ 与 /wiki/ 两份材料：默认只列出，--apply 才合并（旧 id 保留为别名，引用照常可读）")
    .option("--space <id>", "只处理这个空间")
    .option("--apply", "真的合并")
    .action(async (o) => {
      const app = await open();
      const { mergeDuplicateDocs } = await import("../../../../context/sources/links/duplicates.ts");
      const r = await mergeDuplicateDocs(app, { space: o.space, dryRun: !o.apply });
      if (r.dryRun) {
        console.log(`${r.pairs} 对重复${r.pairs ? "（加 --apply 合并）" : ""}`);
        for (const p of r.sample ?? []) console.log(`  ${p.docx.id} → ${p.wiki.id}《${p.wiki.title}》`);
      } else console.log(`合并了 ${r.merged}/${r.pairs} 对`);
    });
  lark
    .command("docs-missing")
    .description("链接里读不到的飞书文档（多半是没有权限）")
    .option("--retry", "立即重试（包括次数用完已放弃的，不包括 --ignore 过的）")
    .option("--ignore <urls>", "不再重试：逗号分隔的链接，或 all")
    .option("--all", "连已放弃的也列出")
    .action(async (o) => {
      const { scheduleIngest } = await import("../../../../kernel/agent/jobs.ts");
      const app = await open();
      const m = await import("../docs/lark-docs.ts");
      if (o.ignore) console.log(`不再重试 ${await m.ignoreMissingDocs(app, o.ignore === "all" ? "all" : String(o.ignore).split(","))} 篇`);
      if (o.retry) {
        const r = await m.retryMissingDocs(app, { force: true });
        console.log(`重试 ${r.tried} 篇，读到 ${r.imported.length} 篇`);
        for (const d of r.imported) await runJob(async (a) => await scheduleIngest(a, d.spaceId, [d.id], "原先读不到的飞书文档") ?? { runId: "" }, { stream: false });
      }
      for (const d of await m.missingDocs(app, { all: o.all })) console.log(`${d.gaveUp ? "［已放弃］" : `［${d.tries} 次］`}${d.title || "（无标题）"}  ${d.url}  ${d.error}`);
    });
  lark
    .command("docs-check")
    .description("检查飞书文档有没有更新：按上次修改后的天数（lark.capture.docRecheckDays）到期的才查，有修改的重新读并整理")
    .option("--force", "全部检查，不管是否到期")
    .action(async (o) => {
      const { scheduleIngest } = await import("../../../../kernel/agent/jobs.ts");
      const app = await open();
      const { checkLarkDocs } = await import("../docs/lark-docs.ts");
      const r = await checkLarkDocs(app, { force: !!o.force, log: (s) => console.log(s) });
      console.log(`检查 ${r.checked} 篇，飞书里有修改 ${r.edited} 篇`);
      for (const c of r.changed) {
        const done = await runJob(async (a) => await scheduleIngest(a, c.spaceId, c.ids, "飞书文档有更新") ?? { runId: "" }, { stream: false });
        console.log((done.output as { summary?: string }).summary ?? "");
      }
    });
  /** Captured chats picked by id, or by name / kind with --all. */
  async function pickChats(app: App, ids: string[], o: { all?: boolean; name?: string; kind?: string }) {
    const { capturedChats } = await import("../lark-personal.ts");
    if (ids.length) return ids;
    if (!o.all && !o.name && !o.kind) throw new Error("给出会话 id，或用 --name / --kind / --all 选会话");
    return (await capturedChats(app))
      .filter((c) => c.policy !== "skip" && (!o.name || c.name.includes(o.name)) && (!o.kind || c.kind === o.kind))
      .map((c) => c.chatId);
  }
  lark
    .command("backfill [chatIds...]")
    .description("回溯飞书会话的历史消息：服务每次采集推进几页，按月存成历史材料（图片和附件随消息下载）")
    .option("--name <text>", "名字包含这段文字的会话")
    .option("--kind <kind>", "这类会话：group / p2p / topic / bot")
    .option("--all", "所有采集中的会话")
    .option("--days <n>", "往前多少天，0 表示全部", "0")
    .option("--ingest", "回溯完成后交给整理")
    .action(async (ids: string[], o) => {
      const app = await open();
      const { requestBackfill } = await import("../lark-personal.ts");
      const chats = await pickChats(app, ids, o);
      for (const id of chats) await requestBackfill(app, id, Number(o.days), !!o.ingest);
      console.log(`已安排 ${chats.length} 个会话回溯${Number(o.days) ? `往前 ${o.days} 天` : "全部历史"}；服务在每次飞书采集时推进，进度看 omem peer call <机器> lark-captured 或网页材料页`);
    });
  lark
    .command("fill-files [chatIds...]")
    .description("补拉已保存的飞书消息里缺的图片和附件（采集时没下载、下载失败或早期只记了 key 的）")
    .option("--name <text>", "名字包含这段文字的会话")
    .option("--kind <kind>", "这类会话：group / p2p / topic / bot")
    .option("--all", "所有会话")
    .action(async (ids: string[], o) => {
      const app = await open();
      const { fillResources } = await import("../messages/lark-messages.ts");
      const chats = o.all && !o.name && !o.kind && !ids.length ? undefined : await pickChats(app, ids, o);
      let last = 0;
      const p = await fillResources(app, chats, (x) => {
        if (Date.now() - last > 5000) (last = Date.now()), console.log(`${x.done}/${x.total}，读到 ${x.fetched}，失败 ${x.failed}`);
      });
      console.log(`完成 ${p.done}/${p.total}：读到 ${p.fetched}，读不到 ${p.failed}`);
    });

  lark
    .command("bot-permissions")
    .description("检查飞书机器人缺哪些权限（含 @ 人要用的 user_id、邮箱），给出一键申请的链接；--scan 扫码把权限、事件和卡片回调一起补齐")
    .option("--scan", "扫码确认，补齐全部权限、事件和卡片回调")
    .action(async (o) => {
      const app = await open();
      const { checkLarkApp, larkAppSecret, larkScopeLink, LARK_BOT_ADDONS, registerLarkBot, saveLarkSecret } = await import("../lark-setup.ts");
      const cfg = larkConfig(app);
      const secret = larkAppSecret(app.home, cfg.appId, cfg.appSecretEnv);
      if (!cfg.appId || !secret) return console.error("还没有绑定飞书机器人：运行 omem setup → 渠道 → 飞书机器人");
      const check = await checkLarkApp(cfg.appId, secret);
      if (check.error) return console.error(check.error);
      const missing = check.scopesUnknown ? LARK_BOT_ADDONS.scopes.tenant : check.missingScopes;
      if (!missing.length && !o.scan) return console.log(`机器人「${check.botName ?? cfg.appId}」的权限已齐全`);
      if (check.scopesUnknown) console.log("读不到这个应用已开通的权限，下面列出全部需要的（已开通的在页面上会显示为已开通）。");
      else console.log(`缺少 ${missing.length} 项权限：${missing.join("、")}`);
      console.log(`\n在浏览器打开，申请开通（企业里可能需要管理员审批）：\n${larkScopeLink(cfg.appId, missing)}\n`);
      if (!o.scan) return console.log("也可以运行 omem lark bot-permissions --scan 扫码一次补齐（同时补事件和卡片回调）。");
      const { larkCliText } = await import("../lark-cli.ts");
      const creds = await registerLarkBot({
        appId: cfg.appId,
        onQr: (url, expires) => {
          console.log(`用飞书扫码，或在浏览器打开（${Math.round(expires / 60)} 分钟内有效）：\n${url}`);
          const qr = larkCliText(["auth", "qrcode", url, "--ascii"]);
          if (qr) console.log(qr);
        },
      });
      saveLarkSecret(app.home, { ...creds, name: check.botName });
      const after = await checkLarkApp(creds.appId, creds.appSecret);
      console.log(after.missingScopes.length ? `仍缺：${after.missingScopes.join("、")}（可能在等管理员审批）` : "已补齐");
    });

  lark
    .command("user-permissions")
    .description("检查 lark-cli 的本人登录缺哪些权限（读知识库、以本人身份写文档）；--grant 发起授权并打印链接")
    .option("--grant", "发起授权（链接也会发到飞书私聊），确认后自动完成登录")
    .action(async (o) => {
      const app = await open();
      const { cliUser, missingUserScopes, requestUserScopes } = await import("../identity/lark-auth.ts");
      const user = await cliUser();
      const r = await missingUserScopes(["wiki-read", "doc-write"]);
      if (r.unknown) return console.error("读不到 lark-cli 的登录信息：先运行 lark-cli auth login");
      console.log(`lark-cli 登录：${user?.name ?? user?.openId ?? "未知"}`);
      if (!r.missing.length) return console.log("读知识库和写文档的权限都有");
      for (const m of r.missing) console.log(`缺：${m.label}（${m.anyOf.join(" 或 ")}）`);
      if (!o.grant) return console.log("\n运行 omem lark user-permissions --grant 发起授权。");
      const g = await requestUserScopes(app, r.missing.map((m) => m.anyOf[0]), "命令行：");
      console.log(`\n在飞书里打开链接确认：\n${g.url}\n（omem 服务在运行时会自动完成登录；这条命令退出后，也可以再运行一次检查）`);
    });

  lark
    .command("wiki-crawl")
    .description("按目录树读取飞书知识库：不带参数列出进度；给链接开始；--continue / --stop 加爬取 id")
    .argument("[url]", "知识库页面链接（/wiki/…）")
    .option("--space <id>", "存进哪个空间", undefined)
    .option("--depth <n>", "往下读几层子页面")
    .option("--max <n>", "最多读多少篇")
    .option("--batch <n>", "每批读多少篇，读完一批暂停")
    .option("--continue <id>", "继续暂停的爬取")
    .option("--stop <id>", "停止爬取")
    .action(async (url, o) => {
      const app = await open();
      const w = await import("../docs/lark-wiki.ts");
      const n = (v?: string) => (v ? Number(v) : undefined);
      const show = (c: ReturnType<typeof w.crawlSummary>) => console.log(`${c.id}  ${c.status.padEnd(7)} 读了 ${c.read}，待读 ${c.queued}，失败 ${c.failed}，没读 ${c.skipped}  《${c.rootTitle ?? c.root}》`);
      if (o.stop) return show(await w.stopCrawl(app, o.stop));
      let id: string | undefined;
      if (o.continue) id = (await w.continueCrawl(app, o.continue, { batch: n(o.batch), background: false })).id;
      else if (url) id = (await w.startCrawl(app, { spaceId: o.space ?? larkConfig(app).capture.space, url, depth: n(o.depth), maxDocs: n(o.max), batch: n(o.batch) ?? null, by: "cli" }, { background: false })).id;
      if (!id) {
        const list = await w.listCrawls(app);
        return list.length ? list.forEach(show) : console.log("还没有知识库爬取");
      }
      // In the foreground: read this crawl (its batch, or all of it) and report.
      const c = await w.crawlLoop(app, id);
      show(w.crawlSummary(c));
    });

  const kb = lark.command("kb").description("能看到的飞书知识库：发现、归入空间、每晚读一些（只读飞书）");
  kb.command("list")
    .description("列出发现过的知识库：状态、建议的空间和理由、读的进度")
    .option("--status <status>", "new / proposed / later / mapped / ignored / gone / all")
    .action(async (o) => {
      const app = await open();
      const k = await import("../docs/lark-knowledge.ts");
      const list = await k.listKnowledgeBases(app, { status: o.status });
      if (!list.length) return console.log("还没有发现过知识库：运行 omem lark kb discover");
      for (const x of list) {
        const p = x.proposal;
        const where = x.status === "mapped" ? ` → ${x.targetSpace}（${k.PRIORITY_LABELS[x.priority]}${x.paused ? "，暂停" : ""}）` : p && x.status !== "ignored" ? `  建议：${p.action === "create" ? `新建 ${p.newSpace?.id}` : p.action === "map" ? `归入 ${p.space}` : p.action}（${p.reason}）` : "";
        console.log(`${x.id}  ${(x.goneAt ? "gone" : x.status).padEnd(8)} 《${x.name}》${where}  已读 ${x.progress.read}，已有 ${x.progress.known}`);
      }
    });
  kb.command("discover")
    .description("立即发现：列出能看到的知识库，新出现的浅读一层目录，排队交给 kb-scout 提建议（要服务在运行才会执行）")
    .option("--walk <n>", "这次最多浅读几个知识库的目录", "100")
    .action(async (o) => {
      const app = await open();
      const k = await import("../docs/lark-knowledge.ts");
      const r = await k.discoverKnowledgeBases(app, { walk: Number(o.walk) });
      console.log(`看到 ${r.found} 个知识库，新出现 ${r.added}，已看不到 ${r.gone}，浅读了 ${r.walked} 个的目录${r.scoutRunId ? `；已排队提建议（运行 ${r.scoutRunId}）` : ""}`);
      for (const e of r.errors) console.log(`  ${e}`);
    });
  kb.command("read")
    .description("立即从已归入空间的知识库读一批（默认每晚的篇数）；读到的先存着，每晚按篇数交给整理，或用 digest 现在交")
    .option("--limit <n>", "读多少篇")
    .option("--kb <id>", "只读这一个知识库")
    .action(async (o) => {
      const app = await open();
      const k = await import("../docs/lark-knowledge.ts");
      const r = await k.readKnowledgeDaily(app, { limit: o.limit ? Number(o.limit) : undefined, kb: o.kb });
      if (r.skipped) return console.log(r.skipped);
      for (const x of r.results) console.log(`《${x.name}》→ ${x.space}：读了 ${x.read}/${x.share}，已有 ${x.known}，不是文档 ${x.skipped}，失败 ${x.failed}${x.done ? "，读完了" : ""}${x.skippedBecause ? `，跳过：${x.skippedBecause}` : ""}${x.error ? `，出错：${x.error}` : ""}`);
      console.log(`共读 ${r.read} 篇`);
    });
  kb.command("digest")
    .description("把读到、还没整理的文档现在交给整理（要服务在运行才会执行整理）")
    .option("--limit <n>", "交多少篇（默认全部）")
    .option("--kb <id>", "只交这一个知识库的")
    .action(async (o) => {
      const app = await open();
      const k = await import("../docs/lark-knowledge.ts");
      const r = await k.digestPending(app, { limit: o.limit ? Number(o.limit) : undefined, kb: o.kb });
      console.log(`交给整理 ${r.handed} 篇${r.spaces.length ? `（${r.spaces.map((s) => `${s.space} ${s.handed}`).join("、")}）` : ""}，还有 ${r.left} 篇等着`);
    });
  kb.command("failures <id>")
    .description("一个知识库没读到的页面和原因；--retry 把它们重新排到队列最前")
    .option("--retry", "重新排队，下一批读取时再试")
    .option("--limit <n>", "列出多少条", "30")
    .action(async (id, o) => {
      const app = await open();
      const k = await import("../docs/lark-knowledge.ts");
      if (o.retry) {
        const r = await k.retryFailures(app, { kb: id });
        return console.log(`重新排队 ${r.requeued} 个页面`);
      }
      const r = await k.listFailures(app, id, { limit: Number(o.limit) });
      console.log(`没读到 ${r.total} 个页面：${r.kinds.map((x) => `${x.label} ${x.count}`).join("；") || "无"}`);
      for (const x of r.rows) console.log(`  ${x.title || x.url}  ${k.FAILURE_LABELS[x.kind]}${x.tries > 1 ? `（试过 ${x.tries} 次）` : ""}${x.queued ? "，已重新排队" : ""}${x.error ? `  ${x.error.slice(0, 120)}` : ""}`);
    });
  kb.command("map <id> <action>")
    .description("处理一个知识库：accept / map / create / ignore / later / reset / pause / resume / update")
    .option("--space <id>", "map：已有空间")
    .option("--new-id <id>", "create：新空间的 id")
    .option("--name <name>", "create：新空间的名称")
    .option("--kind <kind>", "create：project / topic / learning", "topic")
    .option("--description <text>", "create：这个空间放什么")
    .option("--priority <p>", "high / normal / low")
    .option("--level <l>", "focus / normal / reference")
    .option("--share <n>", "每晚固定读几篇（none 恢复按优先级分）")
    .action(async (id, action, o) => {
      const app = await open();
      const k = await import("../docs/lark-knowledge.ts");
      const body: Record<string, unknown> = { action };
      if (o.space) body.space = o.space;
      if (o.newId) body.newSpace = { id: o.newId, name: o.name ?? o.newId, kind: o.kind, description: o.description ?? "" };
      if (o.priority) body.priority = o.priority;
      if (o.level) body.level = o.level;
      if (o.share !== undefined) body.dailyShare = o.share === "none" ? null : Number(o.share);
      const r = await k.kbAction(app, id, body);
      const x = "kb" in r ? r.kb : null;
      console.log(x ? `《${x.name}》：${k.STATUS_LABELS[x.status]}${x.targetSpace && x.status === "mapped" ? ` → ${x.targetSpace}` : ""}` : "已处理");
      if ("error" in r && r.error) console.log(`目录暂时没读到：${r.error}（每晚读取时会再试）`);
    });
}

export const cli = { cli: larkCommands } satisfies Partial<ModuleManifest>;
