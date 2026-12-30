import { randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { ToolContext } from "../../../kernel/tools/context.ts";
import { HttpError } from "../../../core/util.ts";

// 助手在本人浏览器里“上传文件”时，文件从 omem 到扩展这一段（docs/v2/adapters/browser-extension.md「上传文件」）。
// - 文件只能是这次运行看得到的（和 lark_send_file 同一个口径：runSendFile），不能借上传读这台机器上的任意文件。
// - 任务参数里不放文件内容（poll 返回的数据会很大，运行记录里也不该有），只放一次性的下载地址：
//   绑定交给哪台浏览器、10 分钟内有效、取一次就作废。只在内存里，服务重启后任务会报“取不到文件”，重派即可。
// - 下载走浏览器通道同一套鉴权（只认发起人自己的扩展令牌），再核对浏览器 id。

export const MAX_UPLOAD_FILE = 20 * 1024 * 1024;
/** 一次合计：和扩展执行器把文件交进页面的上限一致（upload-files.ts 的 MAX_UPLOAD_BYTES）。 */
export const MAX_UPLOAD_TASK = 20 * 1024 * 1024;
const TTL_MS = 10 * 60_000;
const MAX_FILES = 10;

interface Ticket { userId: string; path: string; name: string; type: string; size: number; browserId: string; expiresAt: number }
const tickets = new Map<string, Ticket>();

const TYPES: Record<string, string> = {
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".pdf": "application/pdf",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".zip": "application/zip", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
export const uploadType = (name: string) => TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";

export interface UploadFileRef { ref: string; name?: string }
export interface UploadFileTicket { ref: string; name: string; type: string; size: number; url: string }

function sweep(now: number) { for (const [token, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(token); }

/**
 * 把 act 步骤里 upload 的 files 换成一次性下载地址。超过单个或合计 20 MB、每步 10 个时在这里就拒绝，
 * 不派任务。resolve 默认是 runSendFile（测试里换成桩）。
 */
export async function issueUploadFiles<S extends { action: string; files?: UploadFileRef[] }>(ctx: ToolContext, browserId: string, steps: S[],
  resolve?: (ctx: ToolContext, ref: string) => Promise<string>, now = Date.now()): Promise<S[]> {
  if (!steps.some(s => s.action === "upload" && s.files?.length)) return steps;
  const find = resolve ?? (await import("../../../agents/tools.ts")).runSendFile;
  sweep(now);
  let total = 0;
  const out: S[] = [];
  for (const step of steps) {
    if (step.action !== "upload" || !step.files?.length) { out.push(step); continue; }
    if (step.files.length > MAX_FILES) throw new HttpError(400, `一次上传最多 ${MAX_FILES} 个文件`);
    const files: UploadFileTicket[] = [];
    for (const file of step.files) {
      const path = await find(ctx, file.ref);
      const info = await stat(path).catch(() => null);
      if (!info?.isFile()) throw new HttpError(404, `找不到文件 ${file.ref}`);
      if (info.size > MAX_UPLOAD_FILE) throw new HttpError(400, `${file.ref} 超过 20 MB，不能经浏览器上传`);
      total += info.size;
      if (total > MAX_UPLOAD_TASK) throw new HttpError(400, "这次要上传的文件合计超过 20 MB，请分几次");
      const name = (file.name?.trim() || basename(path)).slice(0, 200);
      const token = randomBytes(24).toString("base64url");
      tickets.set(token, { userId: ctx.userId, path, name, type: uploadType(name), size: info.size, browserId, expiresAt: now + TTL_MS });
      files.push({ ref: file.ref, name, type: uploadType(name), size: info.size, url: `/api/browser/bridge/files/${token}` });
    }
    out.push({ ...step, files });
  }
  return out;
}

/** 扩展来取：浏览器对得上、没过期才给，取一次就作废。 */
export function takeUploadFile(token: string, userId: string, browserId: string, now = Date.now()): Ticket {
  sweep(now);
  const ticket = tickets.get(token);
  if (!ticket || ticket.userId !== userId || ticket.browserId !== browserId) throw new HttpError(404, "文件不存在或已经取过");
  tickets.delete(token);
  return ticket;
}

/** 只读登记时的大小：文件在两次之间变大也不多给。 */
export function uploadFileStream(ticket: Ticket) { return createReadStream(ticket.path, ticket.size ? { start: 0, end: ticket.size - 1 } : {}); }
