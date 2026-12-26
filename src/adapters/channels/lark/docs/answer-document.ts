import type { App } from "../../../../core/app.ts";
import { one } from "../../../../core/db.ts";
import { getRun, setRunOutput } from "../../../../kernel/agent/run/runs.ts";
import { findThread } from "../../../../kernel/agent/session/threads.ts";
import { botOfChannel, currentBot } from "../bot-context.ts";
import { larkClient } from "../messages/lark-send.ts";
import { larkConfig } from "../module/config.ts";

// Only the original conversation can receive a document. Never infer a recipient from the
// model's text, a quoted message, or the account the run worked for.
async function reader(app: App, input: Record<string, unknown>, chatId: string) {
  const t = typeof input.conversationId === "string" && await findThread(app, input.conversationId);
  if (!t || !/^lark(:|$)/.test(t.channel) || botOfChannel(t.channel) !== currentBot() || t.key?.split("#")[0] !== chatId) return;
  if (t.settings.group === true) return { member_type: "openchat", member_id: chatId };
  if (t.settings.group !== false || !Array.isArray(input.messageIds)) return;
  const id = input.messageIds.at(-1);
  if (typeof id !== "string") return;
  const row = await one<{ meta: string }>(app.db, "select meta from messages where conversation_id = ? and id = ? and role = 'user'", t.id, id);
  const sender = row && JSON.parse(row.meta).larkSenderId;
  if (typeof sender === "string" && /^ou_[\w-]+$/.test(sender)) return { member_type: "openid", member_id: sender };
}

// Older bots can already create docs but cannot restrict or share them. Avoid creating empty
// documents for every long answer while waiting for the app's new permissions.
async function canShare(app: App) {
  const cfg = larkConfig(app);
  const id = currentBot() === "main" ? cfg.appId : cfg.bots.find(b => b.id === currentBot())?.appId;
  if (!id) return false;
  const result = await larkClient().request({ method: "GET", url: `/open-apis/application/v6/applications/${id}`, params: { lang: "zh_cn" } });
  const scopes: { scope: string; token_types?: string[] }[] = result?.data?.app?.scopes ?? [];
  const have = new Set(scopes.filter(s => !s.token_types || s.token_types.includes("tenant")).map(s => s.scope));
  return have.has("drive:drive") || have.has("docs:doc") ||
    (have.has("docs:permission.member:create") && have.has("docs:permission.setting:write_only"));
}

function checked<T>(r: { code?: number; data?: T }, action: string) {
  if (r.code !== 0) throw new Error(`${action}失败（${r.code}）`);
  return r.data;
}

type Block = { block_type: number; image?: unknown; table?: { property?: { merge_info?: unknown }; merge_info?: unknown } };

async function create(app: App, runId: string, member: NonNullable<Awaited<ReturnType<typeof reader>>>, markdown: string) {
  const { docx, drive } = larkClient();
  if (!docx || !drive || !await canShare(app)) return;
  const converted = checked<{ blocks: Block[]; first_level_block_ids: string[] }>(
    await docx.document.convert({ data: { content_type: "markdown", content: markdown } }), "转换回答");
  const blocks = converted?.blocks;
  // A single atomic insert. Image blocks require a separate upload, otherwise the document
  // would contain blank images. Keep the original Markdown file in both cases.
  if (!converted?.first_level_block_ids?.length || !blocks?.length || blocks.length > 1000 || blocks.some(b => b.image)) return;
  for (const b of blocks) {
    if (b.table) delete b.table.merge_info;
    if (b.table?.property) delete b.table.property.merge_info;
  }
  const created = checked<{ document: { document_id: string } }>(
    await docx.document.create({ data: { title: `omem 回答 · ${runId}` } }), "创建文档");
  const token = created?.document?.document_id;
  if (!token) throw new Error("未返回文档 ID");
  const path = { token };
  // Lock down the empty document before writing any of the answer.
  checked(await drive.v2.permissionPublic.patch({ path, params: { type: "docx" },
    data: { link_share_entity: "closed", external_access_entity: "closed", manage_collaborator_entity: "collaborator_full_access" } }), "关闭链接分享");
  const meta = checked<{ metas: { doc_token: string; url: string }[] }>(
    await drive.meta.batchQuery({ data: { request_docs: [{ doc_token: token, doc_type: "docx" }], with_url: true } }), "读取文档链接");
  const url = meta?.metas?.find(m => m.doc_token === token)?.url;
  if (!url?.startsWith("https://")) throw new Error("未返回文档链接");
  checked(await docx.documentBlockDescendant.create({ path: { document_id: token, block_id: token },
    data: { children_id: converted.first_level_block_ids, descendants: blocks, index: -1 } }), "写入回答");
  checked(await drive.permissionMember.create({ path, params: { type: "docx", need_notification: false },
    data: { ...member, perm: "view" } }), "授予阅读权限");
  return url;
}

/** A delivery retry reuses this turn's document, including after a restart. */
export async function answerDocument(app: App, runId: string, chatId: string, markdown: string) {
  const r = await getRun(app, runId);
  const bot = currentBot();
  const member = await reader(app, r.input, chatId);
  if (!member) return;
  const saved = r.output.larkAnswerDocument as { bot: string; chatId: string; url?: string } | undefined;
  if (saved) return saved.bot === bot && saved.chatId === chatId ? saved.url : undefined;
  const url = await create(app, runId, member, markdown).catch((e) => {
    console.warn(`[omem] 飞书回答改发文件（${runId}）：${(e as Error).message}`);
    return undefined;
  });
  await setRunOutput(app, runId, { larkAnswerDocument: { bot, chatId, url } });
  return url;
}
