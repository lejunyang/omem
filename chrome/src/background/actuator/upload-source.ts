import type { ActuatorStep, BrowserTask } from "../../shared/bridge/bridge-protocol.ts";
import type { BridgeConfig } from "../bridge/bridge-client.ts";

// 上传步骤的文件从哪来：omem 在派任务时把 files 换成一次性下载地址（仓库 src/adapters/remote/bridge/browser-files.ts），
// 这里带浏览器通道的令牌去取。边界：
// - 只取 /api/browser/bridge/files/ 下的地址，拼在当前连接的地址上；任务参数里别的地址一律不认，免得借上传去取任意网址。
// - 单个和一次合计都最多 20 MB，和 omem 那边、执行器交进页面的上限一致；实际长度和登记的大小对不上就不交给页面。
// - 取到的内容只交给执行器放进页面的输入框或拖放区，不存盘、不进 storage。

export const UPLOAD_FILE_LIMIT = 20 * 1024 * 1024;
export const UPLOAD_TASK_LIMIT = 20 * 1024 * 1024;
const PATH = /^\/api\/browser\/bridge\/files\/[A-Za-z0-9_-]{16,64}$/;

export interface UploadTicket { ref?: string; name: string; type?: string; size: number; url: string }
export interface UploadedFile { name: string; type: string; bytes: ArrayBuffer }

export function createUploadSource(config: () => BridgeConfig | null, fetcher: typeof fetch = fetch) {
  // 任务参数里的 files 已被 omem 换成 UploadTicket（协议类型上仍是 {ref,name}），这里按票据读。
  return async (_task: BrowserTask, raw: ActuatorStep, signal?: AbortSignal): Promise<UploadedFile[]> => {
    const step = raw as ActuatorStep & { files?: UploadTicket[] };
    const c = config();
    if (!c) throw new Error("没连上 omem，取不到要上传的文件");
    const files = step.files ?? [];
    if (!files.length) throw new Error("上传步骤没有文件");
    let total = 0;
    const out: UploadedFile[] = [];
    for (const file of files) {
      if (typeof file?.url !== "string" || !PATH.test(file.url)) throw new Error("上传文件的地址不对，请让助手重新发起");
      if (!Number.isInteger(file.size) || file.size < 0 || file.size > UPLOAD_FILE_LIMIT) throw new Error(`${file.name} 超过 20 MB`);
      total += file.size;
      if (total > UPLOAD_TASK_LIMIT) throw new Error("要上传的文件合计超过 20 MB");
      const url = new URL(file.url, c.endpoint.base);
      url.searchParams.set("browser", c.identity.id);
      const response = await fetcher(url, { headers: { authorization: `Bearer ${c.endpoint.token}` }, signal, cache: "no-store" });
      if (!response.ok) throw new Error(response.status === 404 ? `${file.name} 已经取过或过期了，请让助手重新发起` : `取 ${file.name} 失败（HTTP ${response.status}）`);
      const bytes = await response.arrayBuffer();
      if (bytes.byteLength !== file.size) throw new Error(`${file.name} 没有取完整`);
      out.push({ name: String(file.name).slice(0, 200) || "file", type: file.type ?? response.headers.get("content-type") ?? "application/octet-stream", bytes });
    }
    return out;
  };
}
