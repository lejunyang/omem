import { seqReplace } from "../../../../core/seq.ts";
import { isAbsolute, extname, basename } from "node:path";
import { z } from "zod";
import { larkDomainFeature, featuresOf } from "../../../../kernel/identity/features.ts";
import type { ToolContext } from "../../../../kernel/tools/context.ts";
import { larkConfig } from "../module/config.ts";
import { OWNER, userName } from "../../../../core/users.ts";
import { featuresOff } from "../../../../kernel/identity/connections/connections.ts";
import { HttpError, json, truncate } from "../../../../core/util.ts";
import { isToolOwner } from "../../../../kernel/identity/tools.ts";
import { findConnection } from "../../../../kernel/identity/vault.ts";
import { requirePerm } from "../../../../kernel/identity/permissions.ts";
import { canActOnLark } from "../auth/lark-user.ts";
import { needConnection } from "../../../../kernel/identity/connections/connect-wait.ts";
import { held } from "../../../../kernel/tools/approval.ts";
import {
  type DocEditScope, type WikiWriteOperation, type WikiWriteTarget, docEditDecision, wikiWriteDecision,
  WIKI_WRITE_OPERATIONS, type WikiWriteScope, docPreview,
} from "../docs/lark-doc-approval.ts";
import { moduleDef } from "../../../../kernel/tools/registry.ts";
import { all, one } from "../../../../core/db.ts";
import { boardLarkDocument } from "../board-lark-read.ts";
import { getRun } from "../../../../kernel/agent/run/runs.ts";
import { runSendFile } from "../../../../kernel/tools/files.ts";
import { AGENT_NOTE } from "../../../../kernel/asks/asks.ts";

const def = moduleDef("lark");
const written = { output: "lark-doc", kind: "document", label: "飞书文档" } as const;

// ---- Feishu docs written as the owner -------------------------------------------------

/**
 * Writes outside the owner's own place (a knowledge base others read, someone else's folder or doc)
 * wait for the owner's OK, with the place spelled out; the approved call runs again with `approved`.
 */
/**
 * Acting as a person on Feishu (lark-cli user identity): the owner with lark-cli's login, anyone else
 * with their own connection (src/adapters/channels/lark/auth/lark-user.ts) — the call runs as whoever the run works for.
 */
/** Which connection feature a lark-cli command uses (one the account page can turn off), or null. */
export function commandFeature(command: string[], write = false) {
  const f = larkDomainFeature(command, write);
  return write && f === "docs" ? "doc-write" : f;
}

/** A member who turned this feature off in omem (auth/connections.ts featuresOff): not used, though Feishu still grants it. */
export async function featureGate(ctx: ToolContext, feature: string | null | undefined) {
  const user = ctx.larkUserId ?? ctx.userId;
  if (!feature || user === OWNER || !(await featuresOff(ctx.app, user, "lark")).includes(feature)) return;
  const label = featuresOf("lark").find((f) => f.id === feature)?.label ?? feature;
  throw new HttpError(403, `${await userName(ctx.app, user)}在 omem 的账号页关掉了「${label}」：要用就在账号页重新打开（飞书那边的授权还在）`);
}

export async function requireLarkConnection(ctx: ToolContext, feature?: string | null) {
  const user = ctx.larkUserId ?? ctx.userId;
  if (user !== OWNER) {
    await requirePerm(ctx.app, user, "connector.use");
    const delegated = user !== ctx.userId;
    await featureGate(ctx, feature);
    if (!await canActOnLark(ctx.app, user)) throw new HttpError(403, await needConnection(ctx.app, user, delegated ? null : ctx.runId, {
      features: feature ? [feature] : [], reason: delegated ? "没有可用的飞书个人登录（尚未连接或需要重新授权）" : "还没有连接飞书（或连接要重新授权）",
    }) + (delegated ? " 本次先跳过这位成员。" : ""));
  }
  // Like the bot's lark_* tools: omem's own runs only (an outside agent over `omem mcp` has no Feishu scope).
  if (ctx.actor === "agent" && ctx.larkChats === undefined) throw new HttpError(403, "以本人身份用飞书只在 omem 自己的运行里可用");
}

function holdLarkWrite(ctx: ToolContext, name: string, args: Record<string, unknown>, question: string, scope?: Record<string, unknown>) {
  return held(ctx, name, args, question, scope, undefined, ctx.larkUserId);
}

export async function ownerDocGate(ctx: ToolContext, name: string, args: Record<string, unknown>, what: string, personal: boolean, docEditScope?: DocEditScope, scopeNote?: string, wikiWrite?: { operation: WikiWriteOperation; targets: WikiWriteTarget[] }) {
  const user = ctx.larkUserId ?? ctx.userId;
  const delegated = user !== ctx.userId;
  if (personal || (delegated ? ctx.larkApproved : ctx.actor === "user" || ctx.approved)) return null;
  const docDecision = docEditScope ? await docEditDecision(ctx.app, user, docEditScope, name) : null;
  const treeDecision = wikiWrite ? await wikiWriteDecision(ctx.app, user, wikiWrite.operation, wikiWrite.targets) : null;
  const decision = [docDecision, treeDecision].filter(d => d !== null).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (decision?.status === "answered" && decision.approved) return null;
  if (decision?.status === "answered") throw new HttpError(403, `本人已拒绝这项文档编辑${decision.answer ? `：${decision.answer}` : ""}。按理由调整，不要换个方式绕过。`);
  // A concurrent call shares the card, but its own edit has not been scheduled for execution.
  if (decision) return `文档编辑正在等本人批准（${decision.id}），不要重复发审批。当前这处编辑尚未执行；用 wait_answer 等批准后再调用。`;
  const scopeText = scopeNote ? `\n\n${scopeNote}` : docEditScope ? `\n\n批准范围：以上文档的${docEditScope.commands.includes("overwrite") ? "编辑（含整篇覆盖）" : "追加和局部替换"}，包括后续对话中的编辑和失败重试；其他文档、移动或新建需另行批准。` : "";
  const why = name === "lark_write" ? "不是你自己的文件，或会通知到别人" : "不在你的个人文档库或你自己的云空间里";
  const r = await holdLarkWrite(ctx, name, args, `以你的身份${what}${scopeText}\n\n${why}，确认位置和改动后批准。`, docEditScope ? { docEditScope } : undefined);
  if (r.isError) throw new HttpError(403, r.text);
  return r.text;
}

export function registerLarkDocumentTools() {
  def({
    name: "lark_doc_authorize",
    description: "本人希望按目录一次批准时使用：给某个飞书知识库节点（含自身及所有层级子页面、以后新建的子页面）申请可跨运行复用的写入批准。under 填本人指定的节点链接；operations 明确列出新建 create、复制到范围内 copy、局部编辑 edit、范围内移动 move。卡片发到本人的机器人私聊，批准后定时规则也能沿用。这里只申请授权，不写文档；范围外、整篇覆盖仍另行批准。",
    write: true,
    schema: z.object({
      under: z.string().min(1).describe("本人指定的知识库节点链接（/wiki/…），不能用整个知识库或猜测的节点"),
      operations: z.array(z.enum(WIKI_WRITE_OPERATIONS)).min(1).max(4),
      revoke: z.boolean().optional().describe("撤销这个目录中列明操作的长期授权，由账号持有人确认"),
      summary: z.string().min(1).max(500).describe("用途及要批准的改动，例如定时复制周报并在目录内整理"),
    }),
    handler: async (ctx, a) => {
      await requireLarkConnection(ctx, "doc-write");
      const w = await import("../docs/lark-doc-write.ts");
      const place = await w.docPlace(ctx.app, a.under);
      if (!place.node || place.node.nodeType !== "origin") throw new HttpError(400, "under 必须是实际的知识库节点，不能是云空间文档或快捷方式");
      const user = ctx.larkUserId ?? ctx.userId;
      if (ctx.approvedBy === user && (user === ctx.userId ? ctx.approved : ctx.larkApproved))
        return a.revoke ? `已撤销 ${place.label} 的指定目录授权。` : `已批准 ${place.label} 及所有子页面的指定操作；后续在范围内的写入可复用。`;
      const account = isToolOwner(user) ? undefined : (await findConnection(ctx.app, user, "lark"))?.accountId;
      if (!isToolOwner(user) && !account) throw new HttpError(403, "请先连接自己的飞书账号");
      const scope: WikiWriteScope = { root: { spaceId: place.node.spaceId, nodeToken: place.node.nodeToken }, operations: [...new Set(a.operations)].sort(), ...(account && { account }), ...(a.revoke && { revoke: true }) };
      // Compared here rather than as JSON text in SQL: databases differ in how they print a JSON object.
      const sameScope = (s?: WikiWriteScope) => !!s && s.account === account && !!s.revoke === !!a.revoke && s.root?.spaceId === scope.root.spaceId && s.root?.nodeToken === scope.root.nodeToken && JSON.stringify([...(s.operations ?? [])].sort()) === JSON.stringify(scope.operations);
      const pending = (await all<{ id: string; context: string | null }>(ctx.app.db, "select id, context from asks where user_id = ? and tool = 'lark_doc_authorize' and status = 'pending' and json_extract(context, '$.wikiWriteScope') is not null order by created_at desc, id desc", user))
        .find((r) => sameScope(json<{ wikiWriteScope?: WikiWriteScope }>(r.context, {}).wikiWriteScope));
      if (pending) return `节点授权正在等本人批准（${pending.id}），用 wait_answer 等结果，不要重复申请。`;
      const labels = { create: "新建子页面", copy: "完整复制文档到范围内", edit: "追加和局部编辑", move: "范围内移动（来源和目标都在此节点下）" };
      const r = await holdLarkWrite(ctx, "lark_doc_authorize", a, `${a.revoke ? "撤销" : "批准"} ${place.label} 及所有子页面的写入授权？\n节点：${a.under}\n\n用途：${docPreview(a.summary)}\n操作：${scope.operations.map(op => labels[op]).join("、")}\n\n${a.revoke ? "撤销后，这个目录的上述批准不再生效。" : "包括以后新增的子页面，跨会话和定时规则持续有效。整篇覆盖、范围外写入需另行批准；实际操作仍按你的要求执行。"}`, { wikiWriteScope: scope });
      if (r.isError) throw new HttpError(403, r.text);
      return r.text;
    },
  });

  def({
    name: "lark_doc_fetch",
    write: false,
    description:
      "以本人身份读飞书文档的当前内容，带 block id，供 lark_doc_update 的 block_* 局部编辑定位用（只读，不存为材料；要收进知识库用 import_url）。大文档先 scope=outline 看目录，再 scope=section + 标题的 start_block_id 读那一节；只有关键词时 scope=keyword；整张表格用 scope=range，start_block_id 和 end_block_id 都给表格的 id（默认只返回表头和命中的行）。看到 <excerpt> 表示只拿到容器或表格的一部分。默认 DocxXML。",
    schema: z.object({
      doc: z.string().describe("文档链接（/docx/… 或 /wiki/…，可带 #share 选区）"),
      identity: z.enum(["owner", "bot"]).optional().describe("默认 owner（当前飞书个人身份，规则里跟随 act_as）。bot：用 omem 自己的机器人读写，群里同事请你改他的文档时用（不用本人批准）：机器人还没有这篇的权限时，工具会给一个授权链接让你发给他，他同意后 omem 用它把机器人加为这篇的可编辑协作者，再试就行"),
      scope: z.enum(["outline", "section", "range", "keyword"]).optional().describe("不填 = 整篇"),
      keyword: z.string().optional().describe("scope=keyword 的关键词，多个用 | 分隔"),
      start_block_id: z.string().optional(),
      end_block_id: z.string().optional().describe("-1 表示到文末"),
      max_depth: z.number().int().optional().describe("outline：标题层级上限；其他：子树深度（0 只要块本身）"),
      context_before: z.number().int().min(0).max(20).optional(),
      context_after: z.number().int().min(0).max(20).optional(),
      detail: z.enum(["simple", "with-ids", "full"]).optional().describe("默认 with-ids；full 另带样式和引用元数据"),
      format: z.enum(["xml", "markdown"]).optional(),
    }),
    handler: async (ctx, a) => {
      await requireLarkConnection(ctx, "docs");
      const w = await import("../docs/lark-doc-write.ts");
      const input = {
        doc: ctx.incomingWork ? await boardLarkDocument(ctx, a.doc) : a.doc, scope: a.scope, keyword: a.keyword, startBlockId: a.start_block_id, endBlockId: a.end_block_id, maxDepth: a.max_depth,
        contextBefore: a.context_before, contextAfter: a.context_after, detail: a.detail, format: a.format,
      };
      const r = a.identity === "bot"
        ? await botForRequester(ctx, input.doc, () => w.fetchForEdit(ctx.app, input, { asBot: true }))
        : await w.fetchForEdit(ctx.app, input).catch((e) => ownerDenied(ctx, e));
      const max = 60_000;
      const body = r.content.length > max ? `${r.content.slice(0, max)}\n…（已截断，共 ${r.content.length} 字；用 scope=outline / section / range 缩小范围）` : r.content;
      return `版本 ${r.revision ?? "未知"}${r.tips ? `\n飞书的提示：${truncate(r.tips, 300)}` : ""}\n\n${body || "（没有内容）"}`;
    },
  });

  def({
    name: "lark_doc_create",
    description:
      "以本人身份新建飞书文档（lark-cli，文档归本人所有），用于本人让你整理成文档的内容。默认放在本人的个人文档库根目录；parent 可给个人文档库里的页面、知识库页面或云空间文件夹的链接。放在个人文档库或本人自己的文件夹里直接建；放进别人也在用的知识库或别人的文件夹，要本人批准（会把具体位置给本人确认）。content 默认按 Markdown。缺权限时会把授权链接发给本人。",
    write: true,
    // 改的时候可能连标题一起换，新建的都算同一处。
    writes: { ...written, text: a => a.content, target: () => "" },
    schema: z.object({
      title: z.string().min(1).max(200),
      content: z.string().min(1),
      parent: z.string().optional().describe("放在哪里：知识库页面链接（建为它的子页面）、云空间文件夹链接；不填 = 个人文档库根目录"),
      format: z.enum(["markdown", "xml"]).optional(),
      summary: z.string().min(1).max(500).optional().describe("给本人看的一两句改动摘要，写用途和主要内容，不贴正文或 HTML/XML"),
    }),
    handler: async (ctx, a) => {
      await requireLarkConnection(ctx, "doc-write");
      const w = await import("../docs/lark-doc-write.ts");
      const place = await w.placeFor(ctx.app, a.parent);
      // A missing image fails here, before the owner is asked to approve.
      const local = await docFiles(ctx, a.content);
      const wait = await ownerDocGate(ctx, "lark_doc_create", a, `在 ${place.label} 新建文档《${a.title}》。\n${a.summary ? "改动摘要" : "内容预览"}：${docPreview(a.summary ?? a.content)}`, place.personal, undefined, undefined, { operation: "create", targets: place.wiki ? [place.wiki] : [] });
      if (wait) return wait;
      const r = await w.createDoc(ctx.app, { title: a.title, content: (await docCitations(ctx, local.content, a.format !== "xml"))!, format: a.format, place, files: local.files });
      return `已在 ${place.label} 新建《${a.title}》：${r.url || r.documentId}${r.warnings.length ? `\n飞书的提示：${truncate(JSON.stringify(r.warnings), 500)}` : ""}`;
    },
  });

  def({
    name: "lark_doc_update",
    description:
      "以本人身份编辑飞书文档。先用 lark_doc_fetch 读要改的那部分拿到 block id，再按最小范围改：str_replace 把 pattern（一小段行内原文）换成 content（空 content 即删除）；block_replace 换掉一个 block（block_id）或同一父节点下连续的几个（start_block_id + end_block_id），整段、列表、整张表格用它（只改表格里几格的文字用 str_replace）；block_insert_after 在 block_id 后插入；block_delete 删除；block_move_after / block_copy_insert_after 把 src_block_ids 移到 / 复制到 block_id 后；append 追加到末尾；overwrite 整篇覆盖（会丢掉图片、评论和暂不支持的内容，只在本人要求整篇重写时用）。block_* 的 content 默认是 DocxXML（和 lark_doc_fetch 读到的一样，写法见技能 lark-docs），其余默认 Markdown。每次写入后旧 block id 可能失效，再改前重新读。本人自己的文档直接改；共享文档的批准按文档复用，不因换轮或换会话失效。首次调用用 approval_docs 列出本次所有待编辑文档、summary 概括整体改动；批准后这些文档后续的局部编辑和失败重试不重复审批，整篇覆盖需单独批准。",
    write: true,
    writes: { ...written, text: a => a.content, target: a => `${a.doc}#${a.block_id ?? a.start_block_id ?? a.command}` },
    schema: z.object({
      doc: z.string().describe("文档链接（/docx/… 或 /wiki/…）"),
      command: z.enum(["append", "str_replace", "block_replace", "block_insert_after", "block_delete", "block_move_after", "block_copy_insert_after", "overwrite"]),
      content: z.string().optional().describe("写入的内容；block_delete / block_move_after / block_copy_insert_after 不用"),
      pattern: z.string().optional(),
      block_id: z.string().optional().describe("目标或锚点 block id（来自 lark_doc_fetch）；-1 表示文末，0 表示文首"),
      start_block_id: z.string().optional().describe("block_replace / block_delete 的连续范围起点（同一父节点，含），和 end_block_id 成对"),
      end_block_id: z.string().optional().describe("连续范围终点（含）；-1 表示到文末"),
      src_block_ids: z.string().optional().describe("block_move_after / block_copy_insert_after 的源 block id，逗号分隔"),
      revision_id: z.number().int().optional().describe("基于哪个版本改（lark_doc_fetch 返回的 revision）；不填 = 最新"),
      format: z.enum(["markdown", "xml"]).optional(),
      summary: z.string().min(1).max(500).optional().describe("本次任务整体改动的一两句摘要，说明改什么、保留什么；不贴正文或 HTML/XML"),
      identity: z.enum(["owner", "bot"]).optional().describe("默认 owner（当前飞书个人身份，规则里跟随 act_as）。bot：用 omem 自己的机器人读写，群里同事请你改他的文档时用（不用本人批准）：机器人还没有这篇的权限时，工具会给一个授权链接让你发给他，他同意后 omem 用它把机器人加为这篇的可编辑协作者，再试就行"),
      approval_docs: z.array(z.string().min(1)).min(1).max(20).optional().describe("首次审批时列出本次任务所有要编辑的文档链接，一次批准这些文档的后续编辑。只列本人要求修改的文档；不填只批准当前文档"),
    }),
    handler: async (ctx, a) => {
      const w = await import("../docs/lark-doc-write.ts");
      const edit = { doc: a.doc, command: a.command, content: a.content, pattern: a.pattern, format: a.format, blockId: a.block_id, startBlockId: a.start_block_id, endBlockId: a.end_block_id, srcBlockIds: a.src_block_ids, revisionId: a.revision_id, files: [] as import("../docs/lark-doc-write.ts").DocFile[] };
      w.checkUpdate(edit);
      // Local images and diagram files: copied next to the content (a missing one fails before any approval).
      ({ content: edit.content, files: edit.files } = await docFiles(ctx, edit.content));
      // As omem's own bot: a doc someone shared with it. Not the owner's identity, so no owner approval; the
      // owner's access to the doc is not needed either.
      if (a.identity === "bot") {
        if (a.command === "overwrite") throw new HttpError(400, "机器人身份不做整篇覆盖：用局部编辑");
        const content = await docCitations(ctx, edit.content, a.format ? a.format === "markdown" : !a.command.startsWith("block_"));
        const r = await botForRequester(ctx, a.doc, () => w.updateDoc(ctx.app, { ...edit, content }, { asBot: true }));
        return `已用机器人的身份编辑（${a.command}）：${a.doc}${r.revision != null ? `，版本 ${r.revision}` : ""}\n${AGENT_NOTE}之前读到的 block id 可能已失效，再改前用 lark_doc_fetch（identity=bot）重新读。`;
      }
      // A member without a connection is asked for writing too, not just reading (src/kernel/identity/connections/connect-wait.ts).
      await requireLarkConnection(ctx, "doc-write");
      const place = await w.docPlace(ctx.app, a.doc).catch((e) => ownerDenied(ctx, e));
      const places = [place];
      for (const doc of a.approval_docs ?? []) {
        if (doc === a.doc) continue;
        const other = await w.docPlace(ctx.app, doc);
        if (!places.some((p) => p.objToken === other.objToken && p.objType === other.objType)) places.push(other);
      }
      // Block edits are partial edits: the same approval class as append / str_replace (older grants keep covering them).
      const scope = { documents: places.map((p) => `${p.objType}:${p.objToken}`), commands: a.command === "overwrite" ? ["append", "str_replace", "overwrite"] : ["append", "str_replace"] };
      const verb = {
        append: "追加内容", str_replace: "局部替换", block_replace: "替换段落或表格", block_insert_after: "插入内容", block_delete: "删除段落",
        block_move_after: "调整段落顺序", block_copy_insert_after: "复制段落", overwrite: "整篇覆盖（会替换原有富文本）",
      }[a.command];
      const targets = places.map((p) => `- ${p.label}`).join("\n");
      const wikiWrite = a.command !== "overwrite" && places.every(p => p.wiki) ? { operation: "edit" as const, targets: places.map(p => p.wiki!) } : undefined;
      const wait = await ownerDocGate(ctx, "lark_doc_update", a, `编辑以下文档：\n${targets}\n\n${a.summary ? "改动摘要" : "内容预览"}：${docPreview(a.summary ?? a.content ?? verb)}\n首次操作：${verb}`, places.every((p) => p.personal), scope, undefined, wikiWrite);
      if (wait) return wait;
      const r = await w.updateDoc(ctx.app, { ...edit, content: await docCitations(ctx, edit.content, a.format ? a.format === "markdown" : !a.command.startsWith("block_")) }).catch((e) => ownerDenied(ctx, e));
      const extra = [
        r.result && r.result !== "success" ? `结果：${r.result}` : "",
        r.newBlocks.length ? `新 block：${r.newBlocks.map((b) => `${b.block_id}${b.block_type ? `（${b.block_type}）` : ""}`).join("、")}` : "",
        r.warnings.length ? `飞书的提示：${truncate(JSON.stringify(r.warnings), 500)}` : "",
        r.tips ? `建议：${truncate(r.tips, 300)}` : "",
      ].filter(Boolean);
      return `已编辑（${a.command}）：${a.doc}（${place.label}）${r.revision != null ? `，版本 ${r.revision}` : ""}${extra.length ? `\n${extra.join("\n")}` : ""}\n${AGENT_NOTE}之前读到的 block id 可能已失效，再改前重新 lark_doc_fetch。`;
    },
  });

  def({
    name: "lark_doc_copy",
    description: "以本人身份用飞书官方 wiki +node-copy 完整复制知识库文档，保留表格、图片和排版，原文档不变；只复制当前文档，不递归复制子页面。doc 给来源文档或知识库链接；target 给目标父节点链接或 my_library；title 可改新副本标题。共享目标先发批准卡，已有 lark_doc_authorize 的 copy 范围则复用。成功后读返回的新节点核对标题、正文和位置；状态不明先查远端，不能盲目重试。",
    write: true,
    schema: z.object({
      doc: z.string().min(1), target: z.string().min(1), title: z.string().min(1).max(200).optional(),
      summary: z.string().min(1).max(500).describe("复制用途，给本人批准时看"),
    }),
    handler: async (ctx, a) => {
      await requireLarkConnection(ctx, "doc-write");
      const w = await import("../docs/lark-doc-write.ts");
      await w.checkCopyScopes(ctx.app);
      const from = await w.docPlace(ctx.app, a.doc);
      const to = await w.placeFor(ctx.app, a.target);
      if (!from.node || !to.wiki) throw new HttpError(400, "完整复制目前需要知识库里的来源文档，目标需为知识库节点或 my_library");
      const wait = await ownerDocGate(ctx, "lark_doc_copy", a, `把 ${from.label} 完整复制到 ${to.label}${a.title ? `，新标题《${a.title}》` : ""}。\n改动摘要：${docPreview(a.summary)}`, to.personal, undefined, undefined, { operation: "copy", targets: [to.wiki] });
      if (wait) return wait;
      return `已完整复制到 ${to.label}：\n${JSON.stringify(await w.copyDoc(ctx.app, from.node, to.wiki, a.title))}\n请回读新节点核对标题、正文和位置。`;
    },
  });

  def({
    name: "lark_doc_move",
    description:
      "以本人身份移动飞书文档：移到知识库页面下（target 给页面链接）、知识库根目录（target=my_library 表示个人文档库根目录），或把知识库页面移到云空间文件夹（target 给文件夹链接）。来源和目标都在本人自己的地方时直接移；涉及别人也在用的知识库或别人的文件夹，要本人批准。",
    write: true,
    schema: z.object({ doc: z.string().describe("要移动的文档或知识库页面链接"), target: z.string().describe("目标：知识库页面链接、云空间文件夹链接或 my_library") }),
    handler: async (ctx, a) => {
      await requireLarkConnection(ctx, "doc-write");
      const w = await import("../docs/lark-doc-write.ts");
      const from = await w.docPlace(ctx.app, a.doc);
      const to = await w.placeFor(ctx.app, a.target);
      const wikiWrite = from.wiki && to.wiki ? { operation: "move" as const, targets: [from.wiki, to.wiki] } : undefined;
      const wait = await ownerDocGate(ctx, "lark_doc_move", a, `把 ${from.label} 移到 ${to.label}`, from.personal && to.personal, undefined, undefined, wikiWrite);
      if (wait) return wait;
      const r = await w.moveDoc(ctx.app, from, to);
      return `已把 ${from.label} 移到 ${to.label}${r ? `：${truncate(JSON.stringify(r), 300)}` : ""}`;
    },
  });
}

/** The colleague whose request this turn is (their message in a group the owner is in), with their Feishu id in the main bot's app. */
async function requesterOf(ctx: ToolContext): Promise<{ openId: string; name: string } | null> {
  const r = ctx.runId ? await getRun(ctx.app, ctx.runId) : null;
  const ids = r?.kind === "ask" ? ((r.input.messageIds as string[] | undefined) ?? []) : [];
  if (!ids.length) return null;
  const row = await one<{ id: string | null; name: string | null }>(
    ctx.app.db,
    `select json_extract(meta, '$.askerId') id, json_extract(meta, '$.asker') name from messages where id in (${ids.map(() => "?").join(",")}) and role = 'user' and json_extract(meta, '$.askerId') is not null order by created_at desc limit 1`,
    ...ids,
  );
  return row?.id ? { openId: row.id, name: row.name ?? "" } : null;
}

/**
 * A doc call as omem's own bot. When the bot cannot open the doc and this turn is a colleague's
 * request, the colleague's grant (auth/grants.ts: one link, agreed once and kept) adds the bot as an
 * editor of this doc, and the call goes again. Without a grant yet: the link, for the agent to send them.
 */
async function botForRequester<T>(ctx: ToolContext, doc: string, fn: () => Promise<T>): Promise<T> {
  if (ctx.userId !== OWNER) throw new HttpError(403, "成员只能使用自己的飞书连接读写文档");
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 403 && e.message.startsWith("机器人「"))) throw e;
    const who = await requesterOf(ctx);
    if (!who) throw e;
    const g = await import("../identity/grants.ts");
    if (!await g.hasGrant(ctx.app, who.openId)) {
      const link = await g.grantLink(ctx.app, who);
      throw new HttpError(403, `机器人还没有这篇文档的权限。把这个授权链接写进你的回复发给${who.name || "对方"}（@他）：${link}\n他在飞书里打开点同意就行（只有他本人能完成，半小时内有效；授权会保存，以后他的文档不用再授权）。同意后 omem 用它把机器人加为这篇的可编辑协作者；他说好了以后再用 identity=bot 重试，这一轮不要换本人的身份去改。`);
    }
    const appId = larkConfig(ctx.app).appId!;
    const { larkCliAs } = await import("../auth/lark-user.ts");
    await larkCliAs(ctx.app, g.guestUserId(who.openId), ["drive", "+member-add", "--as", "user", "--token", doc, "--member-type", "appid", "--member-id", appId, "--perm", "edit", "--yes"], 60_000);
    return fn();
  }
}

/** The owner cannot open or edit the doc: say what to do instead of only the lark-cli error. */
async function ownerDenied(ctx: ToolContext, e: unknown): Promise<never> {
  if ((ctx.larkUserId ?? ctx.userId) !== OWNER) throw e;
  const app = ctx.app;
  const msg = (e as Error).message;
  const bot = (await one<{ value: string }>(app.db, "select value from kv where key = 'lark_bot_name'"))?.value || "omem 的机器人";
  if (/3380004|no permission|lacks view|forbidden|没有权限|无权限/i.test(msg) && !/机器人/.test(msg))
    throw new HttpError(403, `本人没有这篇文档的权限（${truncate(msg, 160)}）。是群里同事请你改他的文档的话，不要让对方给本人开权限：用 identity=bot 让机器人「${bot}」来改（它还没有权限时工具会给一个授权链接，发给他同意即可）。`);
  throw e;
}

/**
 * A Feishu doc carries no omem citations: `src:…`, `mem:…`, `[[页面]]` open nothing for its readers,
 * and a share link runs out. What has a place of its own outside omem (another Feishu doc, a Feishu
 * message, a web page) keeps a link to that original; anything else stays as its words. The agent is
 * told to write the substance out in the doc (skills/library/lark-docs).
 */
async function docCitations(ctx: ToolContext, content: string | undefined, markdown: boolean) {
  if (!content || !/(?:src|mem|msg|wiki):|\[\[/.test(content)) return content;
  const { citationUrl } = await import("../../../../kernel/channels/citations.ts");
  const open = async (ref: string) => {
    try {
      return await citationUrl(ctx.app, ref);
    } catch {
      return null;
    }
  };
  const attr = (url: string) => url.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  let out = await seqReplace(content, /<a\s+href="((?:src|mem|msg|wiki):[^"]*)"\s*>([\s\S]*?)<\/a>/g, async (_all, ref: string, label: string) => {
    const url = await open(ref);
    return url ? `<a href="${attr(url)}">${label}</a>` : label;
  });
  if (markdown)
    out = (await seqReplace(out, /\[([^\]]*)\]\(((?:src|mem|msg|wiki):[^)\s]*)\)/g, async (_all, label: string, ref: string) => {
        const url = await open(ref);
        return url ? `[${label}](${url})` : label;
      }))
      .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_all, slug: string, label?: string) => label ?? slug);
  return out;
}

/**
 * Local files the content names (`<img path="@…">`, `<whiteboard path="@…">`; `@@` is a literal @):
 * lark-cli reads them only relative to the folder the host writes the content into, which the agent
 * never sees. Each is looked up where this run sees it, as lark_send_file does (in a sandbox: this
 * run's /tmp, workspace, $OMEM_ARTIFACTS), copied next to the content and named relative to it.
 */
async function docFiles(ctx: ToolContext, content: string | undefined) {
  const at = /(\bpath\s*=\s*)(["'])@(?!@)([^"']+)\2/g;
  if (!content || !content.match(at)) return { content, files: [] as import("../docs/lark-doc-write.ts").DocFile[] };
  const { statSync } = await import("node:fs");
  const files: import("../docs/lark-doc-write.ts").DocFile[] = [];
  const named = new Map<string, string>();
  for (const m of content.matchAll(at)) {
    const ref = m[3];
    if (named.has(ref)) continue;
    const path = ref.trim();
    let file: string;
    try {
      file = await runSendFile(ctx, path);
      if (!isAbsolute(file)) throw new HttpError(400, "给文件的绝对路径");
      if (!statSync(file).isFile()) throw new HttpError(400, "不是文件");
    } catch (e) {
      throw new HttpError(e instanceof HttpError ? e.status : 400, `文档里的本地文件 ${path}：${(e as Error).message.replace(/^ENOENT.*$/, "找不到这个文件")}`);
    }
    if (statSync(file).size > 20 * 1024 * 1024) throw new HttpError(400, `文档里的本地文件 ${path} 超过 20MB：压缩或缩小后再给`);
    const ext = extname(file).replace(/[^\w.]+/g, "");
    const stem = basename(file, extname(file)).replace(/[^\w.-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "");
    const name = `omem-files/${files.length + 1}-${stem || "file"}${ext}`;
    files.push({ name, path: file });
    named.set(ref, name);
  }
  return { content: content.replace(at, (_all, pre: string, q: string, ref: string) => `${pre}${q}@${named.get(ref)}${q}`), files };
}

// ---- Other Feishu data as the owner (lark-cli commands, by lark-cli's own risk label) ----------

export const larkCommand = z.array(z.string()).min(1).max(60).describe("lark-cli 之后的参数，如 [\"sheets\", \"+cells-get\", \"--url\", \"https://…/sheets/xxx\", \"--range\", \"A1:D20\"]；不写 lark-cli 本身，不写 --as");
