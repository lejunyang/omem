import * as vscode from "vscode";
import type { Api, Folder, RunAt, Space } from "./api";

export type Project = {
  key: string;
  folder?: vscode.WorkspaceFolder;
  space?: Space;
  user: string;
  /** Only the work checked out here belongs in the editor context, never an unrelated review opened from the list. */
  checkout?: RunAt;
  manual: boolean;
};

export type Work = {
  rootId: string; latestId: string; title: string; rounds: number; updatedAt: string;
  spaceId: string | null; repos: { space: string }[];
  stage: { text: string; group: string; cls: string };
};

export function belongs(work: Work, space: string) {
  return work.spaceId === space || work.repos.some((r) => r.space === space);
}

export function norm(p: string) {
  const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:/i.test(s) || process.platform === "win32" ? s.toLowerCase() : s;
}

/** A subdirectory of a monorepo can have a space of its own. Never match on a directory name alone. */
export function enclosingSpace(spaces: Space[], path: string) {
  const here = norm(path);
  return spaces.filter((s) => s.rootPath && (here === norm(s.rootPath) || here.startsWith(norm(s.rootPath) + "/")))
    .sort((a, b) => norm(b.rootPath!).length - norm(a.rootPath!).length)[0];
}

export function activeFolder() {
  const uri = vscode.window.activeTextEditor?.document.uri;
  return (uri && vscode.workspace.getWorkspaceFolder(uri)) || vscode.workspace.workspaceFolders?.[0];
}

export async function identify(api: Api, state: vscode.Memento, folder?: vscode.WorkspaceFolder) {
  const path = folder && api.conn.path(folder.uri);
  const [{ id: user }, spaces, at] = await Promise.all([
    api.get<{ id: string }>("/api/me"),
    api.get<Space[]>("/api/spaces"),
    path ? api.get<{ runs: RunAt[] }>(`/api/code-runs/at?folder=${encodeURIComponent(path)}`).catch(() => null) : null,
  ]);
  const binding = JSON.stringify([api.conn.mode, api.conn.server, api.conn.peer, user, folder?.uri.toString()]);
  const repos = spaces.filter((s) => s.kind === "repo");
  const checkout = at?.runs[0];
  const folders = checkout ? await api.get<{ folders: Folder[] }>(`/api/runs/${checkout.id}/folders`).then((r) => r.folders).catch(() => []) : [];
  const exact = path && folders.find((f) => norm(f.path) === norm(path));
  const auto = repos.find((s) => s.id === (exact ? exact.space : checkout?.space)) ?? (path ? enclosingSpace(repos, path) : undefined);
  const space = auto ?? repos.find((s) => s.id === state.get(binding));
  const key = JSON.stringify([binding, space?.id]);
  const project: Project = { key, user, folder, space, manual: !auto, checkout: auto && checkout };
  return { project, folders, binding, repos };
}

/** Relative to this workspace root only, including for a remote editor. */
export function inProject(project: Project, uri: vscode.Uri) {
  const root = project.folder?.uri;
  if (!root || vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== root.toString()) return;
  return uri.path.slice(root.path.replace(/\/$/, "").length + 1);
}
