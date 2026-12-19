import { clipForDemo, type DemoInfo } from "../demo";
import type { DiagnosticSnapshot } from "./diagnostic-messages";
import type { ClipRequest } from "../omem-client";
import { fitDiagnostic } from "./diagnostic-data";

/** 界面筛完条目后再组装。诊断明细由 omem 渲染，后台快照的权限提示等字段只在本地使用。 */
export function buildDiagnosticClip(
  { diagnostic, screenshot }: Pick<DiagnosticSnapshot, "diagnostic" | "screenshot">,
  options: Pick<ClipRequest, "mode" | "space" | "text"> & { demo?: Pick<DemoInfo, "conversationId" | "spaceId"> | null }
): ClipRequest {
  const page = diagnostic.page;
  // 去掉分组和去重用的本地字段。裁剪上传副本，保留原快照供用户继续筛选。
  const upload = {
    ...diagnostic, errors: diagnostic.errors.map(row => ({ ...row })),
    requests: diagnostic.requests.map(({ page: _page, id: _id, ...request }) => request),
    storageKeys: { local: [...diagnostic.storageKeys.local], session: [...diagnostic.storageKeys.session] }
  };
  fitDiagnostic(upload);
  return clipForDemo({
    mode: options.mode,
    space: options.space,
    text: options.text.trim() || "帮我分析这一页的接口请求和报错",
    title: page.title ? `网页诊断：${page.title}`.slice(0, 200) : "网页诊断",
    pageUrl: page.url.slice(0, 2000),
    images: screenshot ? [{ key: "viewport", title: "可视区截图", data: screenshot }] : [],
    diagnostic: upload
  }, options.demo ?? null);
}
