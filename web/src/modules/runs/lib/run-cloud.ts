/**
 * What a run says about running in the cloud (docs/v2/kernel/external-access.md, docs/v2/adapters/doubao-cloud-backend.md
 * §4.4, §5.1): `run.output.cloudExecution` (a Doubao turn: its commands were not approved here),
 * `run.output.gitExchange` (the run's exchange repository and what came back into the workspace) and
 * `cloudArtifacts` on `GET /api/runs/:id` (documents and files the cloud made). Pure.
 */
export type CloudExecution = { backend: string; commandsApproved: boolean; notice?: string };
export type GitImport = { status: "imported" | "unchanged" | "retained" | string; commits?: number; head?: string; reason?: string; ref?: string };
export type GitExchange = { branch?: string; status?: "open" | "held" | "closed" | "retained" | string; import?: GitImport; deferred?: boolean };
export type CloudArtifact = { id?: number; at?: string; artifactId?: string; type?: string; name?: string; url?: string };

export const EXCHANGE_STATUS: Record<string, string> = { open: "开放", held: "重启时保留着", closed: "已关闭", retained: "裸仓库保留待处理" };

/** The import in words: “导回 3 个提交”, “没有新提交”, “保留待处理”. */
export function importText(i: GitImport | undefined): { text: string; tone: "ok" | "warn" | "muted" } | null {
  if (!i) return null;
  if (i.status === "imported") return { text: `已导回 ${i.commits ?? 0} 个提交`, tone: "ok" };
  if (i.status === "unchanged") return { text: "没有新提交", tone: "muted" };
  if (i.status === "retained") return { text: "没导回，保留待处理", tone: "warn" };
  return { text: i.status, tone: "muted" };
}

/** Only http(s) links are links; anything else stays text. */
export const artifactHref = (a: CloudArtifact) => (a.url && /^https?:\/\//i.test(a.url) ? a.url : null);

const TYPE: Record<string, string> = { doc: "文档", docx: "文档", document: "文档", file: "文件", link: "链接", sheet: "表格", slides: "幻灯片", image: "图片" };
export const artifactType = (t: string | undefined) => (t ? TYPE[t.toLowerCase()] ?? t : "产物");

