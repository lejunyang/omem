import { seqMap } from "../../../../core/seq.ts";
import type { ModuleManifest } from "../../../../kernel/modules/manifest.ts";
import type { PeerCommandSet } from "../../../../kernel/peers/peer-commands.ts";
import { z } from "zod";

const id = z.string().regex(/^[\w-]{1,80}$/);
const LARK_READ = ["+chat-list", "+chat-messages-list", "+threads-messages-list", "+messages-mget", "+messages-search", "+chat-search", "+messages-read-status"] as const;

const peers = {
  commands: {
    "lark-auth": { description: "lark-cli 登录状态", schema: z.object({}), run: async () => (await import("../lark-cli.ts")).larkCli(["auth", "status", "--json", "--verify"]) },
    "lark-chats": {
      description: "本人的飞书会话（类型、免打扰、采集方式）",
      schema: z.object({ pages: z.number().int().min(1).max(10).default(1) }),
      run: async (app, a) => {
        const m = await import("../lark-personal.ts");
        const { userId } = await (await import("../../../../kernel/identity/space-jobs.ts")).hostAccount(app);
        return seqMap(await m.listLarkChats(app, a.pages), async (c) => ({ ...c, policy: await m.capturePolicyFor(app, c, userId) }));
      },
    },
    "lark-captured": { description: "采集过的会话及状态", schema: z.object({}), run: async (app) => (await import("../lark-personal.ts")).capturedChats(app) },
    "lark-recent-docs": {
      description: "本人最近打开的飞书文档（drive +search 的原始返回，只读，用来核对字段）",
      schema: z.object({ days: z.number().int().min(1).max(90).default(3), page_size: z.number().int().min(1).max(20).default(5) }),
      run: async (_app, a) => (await import("../lark-cli.ts")).larkCli(["drive", "+search", "--as", "user", "--query", "", "--opened-since", `${a.days}d`, "--sort", "open_time", "--page-size", String(a.page_size), "--format", "json"]),
    },
    "lark-raw": {
      description: "只读调用 lark-cli 的消息/会话查询，返回原始 JSON（用来核对字段）",
      schema: z.object({
        command: z.enum(LARK_READ),
        chat_id: z.string().regex(/^oc_[\w-]+$/).optional(),
        /** +chat-list lists only groups unless asked for p2p. */
        types: z.enum(["p2p", "group", "p2p,group"]).optional(),
        thread: z.string().regex(/^om[t_][\w-]+$/).optional(),
        message_ids: z.array(z.string().regex(/^om_[\w-]+$/)).max(50).optional(),
        query: z.string().max(64).optional(),
        start: z.string().max(40).optional(),
        end: z.string().max(40).optional(),
        order: z.enum(["asc", "desc"]).optional(),
        page_size: z.number().int().min(1).max(50).default(10),
        reactions: z.boolean().default(false),
      }),
      run: async (_app, a) => {
        const args = ["im", a.command];
        if (a.chat_id)
          args.push("--chat-id", a.chat_id);
        if (a.types && a.command === "+chat-list")
          args.push("--types", a.types);
        if (a.thread)
          args.push("--thread", a.thread);
        if (a.message_ids?.length)
          args.push("--message-ids", a.message_ids.join(","));
        if (a.query)
          args.push("--query", a.query);
        if (a.start)
          args.push("--start", a.start);
        if (a.end)
          args.push("--end", a.end);
        if (a.order)
          args.push("--order", a.order);
        const rawOnly = a.command === "+messages-read-status";
        if (a.command !== "+messages-mget" && !rawOnly)
          args.push("--page-size", String(a.page_size));
        if (!a.reactions && a.command !== "+chat-list" && a.command !== "+chat-search" && !rawOnly)
          args.push("--no-reactions");
        args.push("--as", "user", "--format", "json");
        return (await import("../lark-cli.ts")).larkCli(args);
      },
    },
    "lark-wiki-node": {
      description: "只读查询飞书文档所属的知识库、节点和父节点；names 返回中文知识库名称和完整目录路径",
      schema: z.object({ token: z.string().min(1).max(1000), names: z.boolean().default(false) }),
      run: async (app, a) => {
        const wiki = await import("../docs/lark-wiki.ts");
        return a.names ? wiki.wikiLocation(app, a.token) : wiki.wikiNode(app, a.token);
      },
    },
    "lark-doc-raw": {
      description: "只读调用 lark-cli 的文档读取（fetch：文档内容；media / preview：下载或预览一个素材到临时目录后删除，返回输出和文件名，失败时返回错误；csv：读内嵌表格；meta：文档的最后修改时间等元数据，doc 为链接），返回原始 JSON（用来核对字段）",
      schema: z.object({
        action: z.enum(["fetch", "media", "preview", "csv", "meta"]),
        doc: z.string().url().optional(),
        token: z.string().regex(/^[A-Za-z0-9]+$/).optional(),
        type: z.enum(["media", "whiteboard"]).default("media"),
        sheet_id: z.string().regex(/^[\w-]+$/).optional(),
        max_chars: z.number().int().min(100).max(200000).default(4000),
      }),
      run: async (_app, a) => {
        const { mkdtempSync, readdirSync, statSync, rmSync } = await import("node:fs");
        const { tmpdir } = await import("node:os");
        const { join } = await import("node:path");
        const { larkCli } = await import("../lark-cli.ts");
        const clip = (v: unknown) => JSON.stringify(v).slice(0, a.max_chars);
        if (a.action === "fetch") {
          if (!a.doc || !/feishu\.cn|larksuite\.com|larkoffice\.com/.test(a.doc))
            throw new Error("需要飞书文档链接 doc");
          return clip(await larkCli(["docs", "+fetch", "--doc", a.doc, "--as", "user", "--doc-format", "markdown"], 60000));
        }
        if (a.action === "meta") {
          if (!a.doc)
            throw new Error("需要飞书文档链接 doc");
          const { normalizeDocUrl } = await import("../docs/lark-docs.ts");
          const d = normalizeDocUrl(a.doc);
          return clip(await larkCli(["drive", "metas", "batch_query", "--data", JSON.stringify({ request_docs: [{ doc_token: d.token, doc_type: d.type === "docs" ? "doc" : d.type }] }), "--as", "user"], 60000));
        }
        if (!a.token)
          throw new Error("需要 token");
        if (a.action === "csv") {
          if (!a.sheet_id)
            throw new Error("需要 sheet_id");
          return clip(await larkCli(["sheets", "+csv-get", "--spreadsheet-token", a.token, "--sheet-id", a.sheet_id, "--include-row-prefix=false", "--max-chars", "4000", "--as", "user"], 60000));
        }
        const dir = mkdtempSync(join(tmpdir(), "omem-doc-raw-"));
        try {
          const args = a.action === "preview" ? ["docs", "+media-preview", "--token", a.token] : ["docs", "+media-download", "--token", a.token, "--type", a.type];
          const out = await larkCli([...args, "--output", `./${a.token}`, "--as", "user"], 180000, dir).catch((e) => ({ error: (e as Error).message }));
          return { output: out, files: readdirSync(dir).map((n) => ({ name: n, bytes: statSync(join(dir, n)).size })) };
        }
        finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
    "lark-whois": {
      description: "只读：一个人在 lark-cli（本人身份，id 为它的 open_id）和机器人（id 为机器人的 open_id / user_id / union_id 或 email）眼里的 id、名字和邮箱，用来核对 id 能否互通、权限是否够；id 为 om_ 开头的消息时，返回 lark-cli 按 union_id 读到的发送人和被 @ 的人",
      schema: z.object({
        id: z.string().regex(/^[\w@.+-]{1,120}$/),
        id_type: z.enum(["open_id", "union_id", "user_id", "email"]).default("open_id"),
        as: z.enum(["cli", "bot", "both"]).default("both"),
      }),
      run: async (_app, a) => {
        const out: Record<string, unknown> = {};
        const { larkCli } = await import("../lark-cli.ts");
        if (a.id.startsWith("om_")) {
          const v = await larkCli(["api", "GET", `/open-apis/im/v1/messages/${a.id}`, "--params", JSON.stringify({ user_id_type: "union_id" }), "--as", "user"], 30000).catch((e) => ({ error: (e as Error).message }));
          const item = (v as any).data?.items?.[0];
          return item ? { sender: item.sender, mentions: item.mentions } : v;
        }
        const pick = (u: any) => (u ? { name: u.name, open_id: u.open_id, union_id: u.union_id, user_id: u.user_id, email: u.email || u.enterprise_email } : null);
        if (a.as !== "bot" && a.id_type === "open_id") {
          try {
            const v = await larkCli(["contact", "+search-user", "--user-ids", a.id, "--as", "user"], 30000);
            out.cli = v.data?.users ?? v.data;
          }
          catch (e) {
            out.cli = { error: (e as Error).message };
          }
        }
        if (a.as !== "cli") {
          const err = (e: unknown) => {
            const x = e as {
              response?: {
                data?: {
                  code?: number;
                  msg?: string;
                };
              };
              message: string;
            };
            return { error: x.response?.data ? `${x.response.data.code} ${x.response.data.msg}` : x.message };
          };
          try {
            const { larkClient } = await import("../messages/lark-send.ts");
            const c = larkClient();
            if (a.id_type === "email") {
              const r = await c.contact.user.batchGetId({ data: { emails: [a.id], include_resigned: false }, params: { user_id_type: "user_id" } });
              out.botByEmail = r.code ? { error: `${r.code} ${r.msg}` } : r.data?.user_list;
            }
            else {
              const r = await c.contact.user.get({ path: { user_id: a.id }, params: { user_id_type: a.id_type } });
              out.bot = r.code ? { error: `${r.code} ${r.msg}` } : pick(r.data?.user);
            }
          }
          catch (e) {
            out[a.id_type === "email" ? "botByEmail" : "bot"] = err(e);
          }
        }
        return out;
      },
    },
    "lark-bot-permissions": {
      description: "飞书机器人缺哪些权限（含 @ 人要用的 user_id、邮箱）和事件订阅（收消息、表情反馈、会议邀请、卡片回调），返回一键申请的链接；scan: true 时在后台发起扫码补齐，返回二维码链接（在飞书里打开确认）",
      schema: z.object({ scan: z.boolean().default(false), raw: z.boolean().default(false), bot: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/).default("main") }),
      run: async (app, a) => {
        const { hostAccount } = await import("../../../../kernel/identity/space-jobs.ts");
        const { checkLarkBots, updateLarkBotByScan, rawAppInfo } = await import("../bot/lark-bot-check.ts");
        // What Feishu itself says about the app's scopes and events, to check what the summary reads.
        if (a.raw)
          return rawAppInfo(app, a.bot);
        const bots = await checkLarkBots(app);
        const main = bots.find((b) => b.ref === a.bot);
        if (!main)
          throw new Error("还没有绑定飞书机器人");
        if (main.error && !main.name)
          throw new Error(main.error);
        const out: Record<string, unknown> = {
          bot: main.name,
          scopesUnknown: main.scopes.unknown,
          missing: main.scopes.missing,
          link: main.scopes.link,
          events: main.events,
          callbacks: main.callbacks,
          reactionsQuiet: main.reactionsQuiet,
          // What people connecting their own Feishu need and the app lacks (main app only).
          ...(main.members ? { members: main.members } : {}),
          ...(main.docs ? { docs: main.docs } : {}),
          others: bots.filter((b) => b.ref !== a.bot).map((b) => ({ ref: b.ref, name: b.name, error: b.error, missing: b.scopes.missing, eventsMissing: b.events.missing.map((e) => e.name) })),
        };
        if (a.scan)
          out.scan = await updateLarkBotByScan(app, a.bot, (await hostAccount(app)).userId);
        return out;
      },
    },
    "lark-doc-subscribe": {
      description: "让机器人订阅飞书文档的变化（文档变化规则用；返回订阅成功与否和原因）：link 订阅这一篇（文档、表格、多维表格或知识库页面）；retryFailed 立即重试之前被拒的（最多 100 篇）；都不给时列出订阅情况",
      schema: z.object({ link: z.string().url().max(500).optional(), retryFailed: z.boolean().default(false) }),
      run: async (app, a) => {
        const { docRef, docSubscriptions, retryFailedSubscriptions, subscribeDoc } = await import("../docs/lark-doc-events.ts");
        if (a.link) {
          const ref = await docRef(app, a.link);
          return { title: ref.title ?? "", token: ref.token, type: ref.type, ...(await subscribeDoc(app, ref, { link: ref.url })) };
        }
        if (a.retryFailed)
          return retryFailedSubscriptions(app);
        const list = await docSubscriptions(app);
        return { ok: list.filter((s) => s.status === "ok"), failed: list.filter((s) => s.status === "failed").length, errors: [...new Set(list.map((s) => s.error).filter(Boolean))] };
      },
    },
    "lark-docs-refresh": {
      description: "重新读取已保存的飞书文档（下载图片、画板等素材，导入链接的文档），在后台运行，完成后发通知；metadataOnly 只更新中文知识库和目录（同时写进知识库目录树），unchecked 只挑从没读过目录位置的文档，ids 可限于指定材料；stop: true 在当前这篇读完后停下",
      schema: z.object({ space: z.string().max(64).optional(), limit: z.number().int().min(1).max(10000).optional(), metadataOnly: z.boolean().default(false), unchecked: z.boolean().optional(), ids: z.array(id).min(1).max(100).optional(), stop: z.boolean().optional() }),
      run: async (app, a) => {
        const { refreshInBackground } = await import("../docs/lark-docs.ts");
        return refreshInBackground(app, a);
      },
    },
    "lark-kb-home": {
      description: "已归入业务空间的飞书知识库里，落在别的空间的文档（文档里的链接跟着读进了父文档的空间、最近打开的文档留在个人空间等）：默认只列出会移动、合并（目标空间已有同一篇）和不动（本人手动放的）的数量与样例（dryRun），dryRun: false 才执行；kb 只看一个知识库。id、标注和引用不变",
      schema: z.object({ kb: z.string().max(80).optional(), dryRun: z.boolean().default(true) }),
      run: async (app, a) => (await import("../../../../context/sources/intake/kb-home.ts")).rehomeKb(app, a),
    },
    "lark-kb-list": {
      description: "能看到的飞书知识库（发现过的）：状态（还没判断 / 有建议 / 先放着 / 已归入 / 不读，gone 是已看不到的）、建议的空间和理由、优先级、每晚读的进度；附发现和最近一晚读取的情况",
      schema: z.object({ status: z.enum(["new", "proposed", "later", "mapped", "ignored", "gone", "all"]).optional(), limit: z.number().int().min(1).max(2000).default(200) }),
      run: async (app, a) => {
        const k = await import("../docs/lark-knowledge.ts");
        const list = await k.listKnowledgeBases(app, { status: a.status });
        return {
          ...await k.knowledgeOverview(app),
          total: list.length,
          kbs: list.slice(0, a.limit).map((kb) => ({
            id: kb.id, name: kb.name, type: kb.spaceType, status: kb.status, gone: !!kb.goneAt, target: kb.targetSpace, priority: kb.priority, level: kb.level, dailyShare: kb.dailyShare, paused: kb.paused,
            proposal: kb.proposal && { action: kb.proposal.action, space: kb.proposal.space, newSpace: kb.proposal.newSpace, priority: kb.proposal.priority, level: kb.proposal.level, reason: kb.proposal.reason, at: kb.proposal.at },
            sample: kb.sample && { roots: kb.sample.rootCount, more: kb.sample.more, titles: kb.sample.roots.slice(0, 8).map((r) => r.title), error: kb.sample.error },
            progress: kb.progress,
          })),
        };
      },
    },
    "lark-kb-discover": {
      description: "立即发现能看到的飞书知识库（只读）：新出现的浅读一层目录，交给 kb-scout 提建议；在后台运行，进度和结果看 lark-kb-list",
      schema: z.object({}),
      run: async (app) => (await import("../docs/lark-knowledge.ts")).startDiscovery(app),
    },
    "lark-kb-read": {
      description: "立即从已归入空间的飞书知识库读一批（只读）：limit 篇（默认每晚的篇数），kb 只读这一个知识库；在后台运行，结果看 lark-kb-list 的 reading。读到的先存着等整理（lark-kb-digest）",
      schema: z.object({ limit: z.number().int().min(1).max(500).optional(), kb: z.string().regex(/^[\w-]{1,80}$/).optional() }),
      run: async (app, a) => {
        const { HttpError } = await import("../../../../core/util.ts");
        const k = await import("../docs/lark-knowledge.ts");
        if (a.kb && (await k.getKb(app, a.kb))?.status !== "mapped")
          throw new HttpError(409, `知识库 ${a.kb} 还没有归入空间`);
        return k.startReading(app, a);
      },
    },
    "lark-kb-digest": {
      description: "把飞书知识库里读到、还没整理的文档现在交给整理（按空间排队的 ingest 运行）：默认全部，limit 限制篇数，kb 只交这一个知识库的",
      schema: z.object({ limit: z.number().int().min(1).max(5000).optional(), kb: z.string().regex(/^[\w-]{1,80}$/).optional() }),
      run: async (app, a) => (await import("../docs/lark-knowledge.ts")).digestPending(app, a),
    },
    "lark-kb-failures": {
      description: "一个飞书知识库没读到的页面：按原因的数量和最近的若干条（标题、原因、试过几次）；retry: true 把它们重新排到队列最前，下一批读取时再试（kinds 只重试这些原因：login / permission / network / unknown / other / unsupported / gone）。不带 kb 且 retry 时重试所有已归入的知识库",
      schema: z.object({ kb: z.string().regex(/^[\w-]{1,80}$/).optional(), retry: z.boolean().default(false), kinds: z.array(z.enum(["login", "permission", "unsupported", "gone", "network", "unknown", "other"])).max(7).optional(), limit: z.number().int().min(1).max(200).default(30) }),
      run: async (app, a) => {
        const { HttpError } = await import("../../../../core/util.ts");
        const k = await import("../docs/lark-knowledge.ts");
        if (a.retry)
          return k.retryFailures(app, { kb: a.kb, kinds: a.kinds });
        if (!a.kb)
          throw new HttpError(400, "列出没读到的页面要给 kb；所有知识库的数量看 lark-kb-list 的 progress.missing");
        return k.listFailures(app, a.kb, { limit: a.limit });
      },
    },
    "lark-kb-map": {
      description: "处理一个飞书知识库（只改 omem 自己的库，读飞书仍是只读）：accept 采纳建议；map 归入已有空间（space）；create 新建空间（new_space）；ignore 不读；later 先放着；reset 重新交给 kb-scout；pause / resume 暂停或继续每晚的读取；update 改 priority / level / daily_share",
      schema: z.object({
        kb: z.string().regex(/^[\w-]{1,80}$/),
        action: z.enum(["accept", "map", "create", "ignore", "later", "reset", "pause", "resume", "update"]),
        space: z.string().max(80).optional(),
        new_space: z.object({ id: z.string(), name: z.string(), kind: z.enum(["project", "topic", "learning"]).optional(), description: z.string() }).optional(),
        priority: z.enum(["high", "normal", "low"]).optional(),
        level: z.enum(["focus", "normal", "reference"]).optional(),
        daily_share: z.number().int().min(0).max(2000).nullable().optional(),
      }),
      run: async (app, a) => {
        const { HttpError } = await import("../../../../core/util.ts");
        const k = await import("../docs/lark-knowledge.ts");
        const body = { action: a.action, space: a.space, newSpace: a.new_space, priority: a.priority, level: a.level, dailyShare: a.daily_share };
        const parsed = k.kbActionSchema.safeParse(Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)));
        if (!parsed.success)
          throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
        const r = await k.kbAction(app, a.kb, parsed.data);
        const kb = "kb" in r ? r.kb : null;
        return { ...r, kb: kb && { id: kb.id, name: kb.name, status: kb.status, target: kb.targetSpace, priority: kb.priority, level: kb.level, paused: kb.paused, crawlId: kb.crawlId } };
      },
    },
    "lark-doc-import": {
      description: "立即读取一篇飞书文档成材料（含素材和链接的文档），返回结果；不交给整理，除非 ingest",
      schema: z.object({ url: z.string().url(), space: z.string().max(64).default("personal"), depth: z.number().int().min(0).max(5).optional(), force: z.boolean().default(true), ingest: z.boolean().default(false) }),
      run: async (app, a) => {
        const { one } = await import("../../../../core/db.ts");
        if (!/feishu\.cn|larksuite\.com|larkoffice\.com/.test(a.url))
          throw new Error("需要飞书文档链接");
        const { importLarkDocument } = await import("../docs/lark-docs.ts");
        const r = await importLarkDocument(app, a.space, a.url, { depth: a.depth, force: a.force });
        const src = await one<{
          title: string;
          text: string;
          meta: string;
        }>(app.db, "select title, text, meta from sources where id = ?", r.id);
        const media = Object.values(JSON.parse(src?.meta ?? "{}").media ?? {}) as string[];
        if (a.ingest) {
          const ids = [...(r.status !== "unchanged" ? [r.id] : []), ...r.related];
          if (ids.length)
            await (await import("../../../../kernel/agent/jobs.ts")).scheduleIngest(app, a.space, ids, "远程导入的飞书文档");
        }
        // What still points at Feishu: file links and DocxXML media tags (local images are <img src="omem-file:…">).
        const leftover = /\]\(https?:\/\/[\w.-]+\/file\/[^)]*\)|<img\s(?![^>]*omem-file:)[^>]*>|<(?:whiteboard|source|sheet|cite|synced_reference)\s[^>]*>/g;
        return { ...r, title: src?.title, media: { downloaded: media.filter(Boolean).length, failed: media.filter((m) => !m).length }, remaining: src?.text.match(leftover)?.slice(0, 20) ?? [] };
      },
    },
    "lark-docs-status": {
      description: "飞书文档的状态：后台刷新进度、还引用飞书素材的文档数、本地素材数、读不到的链接数",
      schema: z.object({}),
      run: async (app) => (await import("../docs/lark-docs.ts")).larkDocsStatus(app),
    },
    "lark-docs-missing": {
      description: "链接里读不到的飞书文档（多半是没有权限）：retry 立即重试，ignore 不再重试（链接列表或 \"all\"），all 连已放弃的也列出",
      schema: z.object({ retry: z.boolean().default(false), ignore: z.union([z.literal("all"), z.array(z.string().url()).max(500)]).optional(), all: z.boolean().default(false) }),
      run: async (app, a) => {
        const m = await import("../docs/lark-docs.ts");
        const ignored = a.ignore ? await m.ignoreMissingDocs(app, a.ignore) : 0;
        const retried = a.retry ? await m.retryMissingDocs(app, { force: true }) : null;
        return { ignored, retried, missing: await m.missingDocs(app, { all: a.all }) };
      },
    },
    "lark-docs-check": {
      description: "检查飞书文档有没有更新（按上次修改后的天数到期的那些；force 全部检查），有修改的重新读并交给整理；在后台运行，进度看 lark-docs-status",
      schema: z.object({ force: z.boolean().default(false) }),
      run: async (app, a) => (await import("../docs/lark-docs.ts")).checkInBackground(app, { force: a.force }),
    },
    "lark-poll": { description: "立即采集一次飞书", schema: z.object({}), run: async (app) => (await import("../lark-personal.ts")).pollLark(app) },
    backfill: {
      description: "回溯一个飞书会话的历史",
      schema: z.object({ chat_id: z.string().regex(/^oc_[\w-]+$/), days: z.number().int().min(0).max(3650), ingest: z.boolean().default(false) }),
      run: async (app, a) => {
        const m = await import("../lark-personal.ts");
        const r = await m.requestBackfill(app, a.chat_id, a.days, a.ingest);
        await m.startBackfill(app);
        return r;
      },
    },
    "backfill-status": { description: "飞书历史回溯的总体进度（已完成、进行中、未开始、失败、速度）", schema: z.object({}), run: async (app) => (await import("../lark-personal.ts")).backfillOverview(app) },
    "lark-chat-text": {
      description: "找出正文行数比消息少的飞书会话材料（被新消息盖掉过），按保存的消息重新拼出正文；默认只列出来，apply: true 才改，id 只看一份",
      schema: z.object({ id: z.string().regex(/^s[\w-]+$/).max(64).optional(), apply: z.boolean().default(false) }),
      run: async (app, a) => (await import("../messages/lark-chat-rebuild.ts")).repairChats(app, a),
    },
    "lark-fill-files": {
      description: "补拉已保存的飞书消息里缺的图片和附件（chat_ids 限定会话，不给则全部），在后台运行，完成后发通知；status: true 只看进度",
      schema: z.object({ chat_ids: z.array(z.string().regex(/^oc_[\w-]+$/)).max(500).optional(), status: z.boolean().default(false) }),
      run: async (app, a) => {
        const m = await import("../messages/lark-messages.ts");
        return a.status ? m.fillResourcesStatus() : await m.fillResourcesInBackground(app, a.chat_ids);
      },
    },
  },
  diagnostics: {
    lark: {
      label: "飞书",
      async run(app) {
        const { one } = await import("../../../../core/db.ts");
        const { larkConfig } = await import("./config.ts");
        const cfg = larkConfig(app);
        const count = async (sql: string) => (await one<{
          n: number;
        }>(app.db, sql))?.n ?? 0;
        const kv = async (k: string) => (await one<{
          value: string;
        }>(app.db, "select value from kv where key = ?", k))?.value ?? null;
        return {
          enabled: cfg.enabled,
          capture: { mode: cfg.capture.mode, policies: cfg.capture.policies, backfill: cfg.capture.backfill },
          chats: await count("select count(*) n from lark_cursors where chat_id not like 'thread:%'"),
          backfilling: await count("select count(*) n from lark_cursors where backfill_to_ms is not null and oldest_ms > backfill_to_ms"),
          lastMentionsCheck: await kv("lark_mentions_since_ms") ? new Date(Number(await kv("lark_mentions_since_ms"))).toISOString() : null,
          lastHeartbeat: await kv("heartbeat_at"),
          // Doc media downloads (lark-docs.ts): what runs and waits now, and the docs whose media took long lately.
          media: (await import("../docs/lark-docs.ts")).mediaDownloadState(),
          kbReading: (await import("../docs/lark-knowledge.ts")).readingNow(app),
          // Reaction feedback (lark-feedback.ts): whether the events arrive at all; samples in kv lark_reaction_samples.
          reactions: await (await import("../cards/lark-feedback.ts")).reactionEventsQuiet(app),
        };
      },
    },
  },
} satisfies PeerCommandSet;

export const start = {
  extends: { peerCommands: [peers] },
  // What src/main.ts used to start for Feishu: the bot, the polls and the jobs a restart cut short (module/bind.ts).
  start: async (ctx) => (await import("./bind.ts")).startLark(ctx),
} satisfies Partial<ModuleManifest>;
