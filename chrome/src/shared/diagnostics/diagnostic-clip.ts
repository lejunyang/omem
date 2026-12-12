import { clipForDemo, type DemoInfo } from "../demo";
import type { DiagnosticSnapshot } from "./diagnostic-messages";
import type { ClipRequest } from "../omem-client";

/** 界面筛完条目后再组装。诊断明细由 omem 渲染，后台快照的权限提示等字段只在本地使用。 */
export function buildDiagnosticClip(
  { diagnostic, screenshot }: Pick<DiagnosticSnapshot, "diagnostic" | "screenshot">,
  options: Pick<ClipRequest, "mode" | "space" | "text"> & { demo?: Pick<DemoInfo, "conversationId" | "spaceId"> | null }
): ClipRequest {
  const page = diagnostic.page;
  return clipForDemo({
    mode: options.mode,
    space: options.space,
    text: options.text.trim() || "帮我看看这一页的报错",
    title: page.title ? `页面报错：${page.title}`.slice(0, 200) : "页面报错",
    pageUrl: page.url.slice(0, 2000),
    images: screenshot ? [{ key: "viewport", title: "可视区截图", data: screenshot }] : [],
    // 请求发生时的页面地址只给侧边栏分组用，omem 的接口不收（严格校验），发之前去掉
    diagnostic: { ...diagnostic, failedRequests: diagnostic.failedRequests.map(({ page: _page, ...request }) => request) }
  }, options.demo ?? null);
}
