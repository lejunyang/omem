import type { PluginApi, PluginConnection } from "../../src/kernel/modules/plugins/types.ts";
import { fileChanges, readFile, readPage } from "./pages.ts";
import { registerReadTools } from "./read-tools.ts";
import { registerWriteTools, WRITE_FEATURES } from "./write-tools.ts";

export { fileKey, nodeId } from "./api.ts";
export { figmaColor, figmaToProbe, fitProbes } from "./probe.ts";
export { stylesToTokens, variablesToTokens } from "./tokens.ts";
export { componentCatalog } from "./components.ts";
export { commentsText, readPage, renderPage, richText } from "./pages.ts";

/**
 * Figma (docs/v2/adapters/connectors.md): a design file kept page by page (pages.ts): each page its frames
 * with their text in reading order, links and components, then the comments pinned on it. A watched
 * file yields its pages when it changed; a project or a team yields the files in it that changed.
 */
async function json<T>(c: PluginConnection, path: string): Promise<T> {
  const r = await c.fetch(path, { headers: { accept: "application/json" } });
  const t = await r.text();
  if (!r.ok) throw Object.assign(new Error(`Figma ${path.split("?")[0]}：HTTP ${r.status} ${t.slice(0, 200)}`), { status: r.status });
  return JSON.parse(t) as T;
}

export default function register(api: PluginApi) {
  api.platform({
    provider: "connect-figma",
    features: [
      { id: "design", label: "读设计稿", description: "读你能看到的 Figma 文件：页面、画框里的文字和组件", scopes: ["current_user:read", "file_content:read", "file_metadata:read"] },
      { id: "comments", label: "读评论", description: "连同文件上的评论一起读", scopes: ["file_comments:read"] },
      { id: "projects", label: "读项目和团队的文件列表", description: "盯着一个项目或团队时，找出里面改过的文件", scopes: ["folders:read"] },
      { id: "versions", label: "读版本历史", description: "文件有哪些版本、谁在什么时候改的，也能读某个旧版本", scopes: ["file_versions:read"] },
      { id: "library", label: "读组件库", description: "文件和团队发布的组件、组件集和样式", scopes: ["library_content:read", "library_assets:read", "team_library_content:read"] },
      { id: "variables", label: "读变量（企业版）", description: "文件里的变量和集合：颜色、间距、字号这些设计 token。Figma 只对企业版开放这个接口", scopes: ["file_variables:read"] },
      { id: "dev", label: "读开发资源", description: "节点上挂的开发资源链接（代码、文档、预览）", scopes: ["file_dev_resources:read"] },
      ...WRITE_FEATURES,
    ],
    syncMinutes: 120,
    // A connection may be shared with members, for reading and for comments and dev resources (auth/connection-sharing.ts).
    shareable: true,
    guide: "file 的 id 是文件链接里 /file/ 或 /design/ 后面那段（直接给链接也行）；page 写 <文件 key>:<页面 id>，或带 node-id 的链接；project、team 的 id 在 Figma 网页地址 …/team/<团队 id>/project/<项目 id> 里。\n盯着一个文件（connect_watch kind=file）是每个页面存一份材料，文件改了才重读；connect_read 读 file 是所有页面拼成一份（太长截断），读一页用 page。每页按顶层画框分节，画框里的文字按阅读顺序（同一行用 | 连起来），大字号是小标题，带超链接和回到 Figma 的链接，评论放在所在页面末尾。\n读成材料的只有文字、链接和评论。要节点的尺寸、布局、颜色用 figma_node，渲染图用 figma_render，变量和样式整理成 token 用 figma_tokens，组件和变体用 figma_components；版本等别的接口用 connect_request（/v1/files/<key>/versions）。没打开对应功能时接口回 403，请在账号页打开。",
    readers: [
      {
        kind: "file",
        label: "设计文件",
        id: "文件 key 或文件链接",
        // Read at once: every page in one text, up to FILE_CHARS. Watched: one source per page.
        read: (c, id) => readFile(c, id),
        changes: (c, id, cursor) => fileChanges(c, id, cursor),
      },
      {
        kind: "page",
        label: "设计文件的一个页面",
        id: "<文件 key>:<页面 id>（如 K1:0:1），或带 node-id 的链接（不是页面的节点取它所在的页面）",
        read: (c, id) => readPage(c, id),
      },
      {
        kind: "project",
        label: "项目",
        id: "项目 id",
        async changes(c, id, cursor) {
          const r = await json<{ files: { key: string; last_modified: string }[] }>(c, `/v1/projects/${encodeURIComponent(id)}/files`);
          return changed(r.files, cursor);
        },
      },
      {
        kind: "team",
        label: "团队",
        id: "团队 id",
        async changes(c, id, cursor) {
          const { projects } = await json<{ projects: { id: string }[] }>(c, `/v1/teams/${encodeURIComponent(id)}/projects`);
          const files: { key: string; last_modified: string }[] = [];
          for (const p of projects) files.push(...(await json<{ files: { key: string; last_modified: string }[] }>(c, `/v1/projects/${p.id}/files`)).files);
          return changed(files, cursor);
        },
      },
    ],
  });
  registerReadTools(api);
  registerWriteTools(api);
}

/** Files modified after the cursor, oldest first, each with its own time as the place to continue. */
function changed(files: { key: string; last_modified: string }[], cursor: string | null) {
  const list = files.filter((f) => !cursor || f.last_modified > cursor).sort((a, b) => a.last_modified.localeCompare(b.last_modified));
  return { items: list.map((f) => ({ kind: "file", id: f.key, cursor: f.last_modified })), cursor: list.at(-1)?.last_modified ?? cursor };
}
