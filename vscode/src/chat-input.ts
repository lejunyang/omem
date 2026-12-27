import * as vscode from "vscode";
import { posix } from "node:path";
import type { Api } from "./api";
import { inProject, type Project } from "./project";

export type Attachment = { name: string; filename: string; size: number; label: string; kind: "image" | "file" };
export type ContextItem =
  | { kind: "skill"; name: string; description: string }
  | { kind: "snippet"; name: string; text: string; language: string }
  | { kind: "file"; name: string; bytes: Uint8Array; mime: string; preview?: string; uploaded?: Attachment };

export type Backend = { id: string; name: string; models: string[]; modelNames?: Record<string, string> };
export type Ai = { profile: string; model?: string };
export type Options = { personalSpace: string; backends: Backend[] };
type Skill = { name: string; description: string; status: string; enabled?: boolean; shadowed?: boolean };
export type EditorInfo = { file?: string; selection?: string; branch?: string };

export function editorInfo(project: Project): EditorInfo {
  const editor = vscode.window.activeTextEditor;
  const file = editor && inProject(project, editor.document.uri);
  const selection = file && editor && !editor.selection.isEmpty ? location(file, editor.selection) : undefined;
  const git = vscode.extensions.getExtension<{ getAPI(n: number): {
    getRepository(uri: vscode.Uri): { state: { HEAD?: { name?: string; commit?: string } } } | null;
  } }>("vscode.git");
  let branch: string | undefined;
  if (git?.isActive && project.folder) {
    try {
      const head = git.exports.getAPI(1).getRepository(project.folder.uri)?.state.HEAD;
      branch = head?.name ?? head?.commit?.slice(0, 8);
    } catch { /* Git may be disabled in this window. */ }
  }
  return { file, selection, branch: branch ?? project.branch };
}

function location(file: string, sel: vscode.Selection) {
  const first = sel.start.line + 1;
  const last = sel.end.line + (sel.end.character === 0 ? 0 : 1);
  return `${file}:${first}${last > first ? "-" + last : ""}`;
}

export function snippet(project: Project, editor = vscode.window.activeTextEditor): ContextItem {
  if (!editor || editor.selection.isEmpty) throw new Error("先在编辑器里选中一段代码");
  const { document, selection } = editor;
  const file = inProject(project, document.uri);
  if (!file && vscode.workspace.getWorkspaceFolder(document.uri)) throw new Error("请先切换到选区所在的项目");
  const name = location(file ?? posix.basename(document.uri.path), selection);
  return { kind: "snippet", name, language: document.languageId, text: document.getText(selection) };
}

const MAX_BYTES = 50 * 1024 * 1024;
function checkSize(name: string, size: number) {
  if (size > MAX_BYTES) throw new Error(`${name} 超过了单个附件的 50 MB 限制`);
}

export function fileItem(name: string, bytes: Uint8Array, mime = ""): ContextItem {
  checkSize(name, bytes.byteLength);
  const image = /\.(png|jpe?g|webp|gif|bmp)$/i.exec(name)?.[1].toLowerCase().replace("jpg", "jpeg");
  const preview = image && bytes.byteLength <= 2 * 1024 * 1024 ? `data:image/${image};base64,${Buffer.from(bytes).toString("base64")}` : undefined;
  return { kind: "file", name, bytes, mime, preview };
}

/** A snapshot of what the user chose, including unsaved edits. The webview cannot request arbitrary paths. */
export async function readFileItem(project: Project, uri: vscode.Uri) {
  const name = inProject(project, uri) ?? posix.basename(uri.path);
  const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString() && d.isDirty);
  if (doc) return fileItem(name, Buffer.from(doc.getText(), "utf8"));
  const stat = await vscode.workspace.fs.stat(uri);
  if (stat.type & vscode.FileType.Directory) throw new Error("请选择文件");
  checkSize(name, stat.size);
  return fileItem(name, await vscode.workspace.fs.readFile(uri));
}

/** Search the selected root only. Narrow the query on disk as the user types in a large repository. */
export async function projectFiles(project: Project) {
  const root = project.folder;
  if (!root) throw new Error("先在 VS Code 打开项目文件夹");
  const picker = vscode.window.createQuickPick<vscode.QuickPickItem & { uri: vscode.Uri }>();
  picker.title = `添加项目文件 · ${root.name}`;
  picker.placeholder = "输入文件名，按 Enter 添加到对话";
  let pending: vscode.CancellationTokenSource | undefined;
  const search = async (value: string) => {
    pending?.cancel();
    pending?.dispose();
    const source = pending = new vscode.CancellationTokenSource();
    picker.busy = true;
    const word = value.trim().replace(/[^\p{L}\p{N}_.\-/]/gu, "*");
    const pattern = new vscode.RelativePattern(root, word ? `**/*${word}*` : "**/*");
    try {
      const uris = await vscode.workspace.findFiles(pattern, undefined, 300, source.token);
      if (source.token.isCancellationRequested) return;
      picker.items = uris.flatMap((uri) => {
        const path = inProject(project, uri);
        if (!path) return [];
        return [{ label: path, uri, iconPath: new vscode.ThemeIcon("file-code") }];
      });
      if (picker.items.length === 1) picker.activeItems = picker.items;
    } catch (e) {
      if (!source.token.isCancellationRequested) picker.placeholder = (e as Error).message;
    } finally {
      if (!source.token.isCancellationRequested) picker.busy = false;
    }
  };
  return new Promise<vscode.Uri[]>((resolve) => {
    let timer: NodeJS.Timeout;
    picker.onDidChangeValue((q) => {
      clearTimeout(timer);
      timer = setTimeout(() => void search(q), 160);
    });
    picker.onDidAccept(() => {
      const file = picker.selectedItems[0] ?? picker.activeItems[0];
      if (!file) return;
      resolve([file.uri]);
      picker.hide();
    });
    picker.onDidHide(() => {
      clearTimeout(timer);
      pending?.cancel();
      pending?.dispose();
      picker.dispose();
      resolve([]);
    });
    picker.show();
    void search("");
  });
}

export async function pickSkill(api: Api, commands: boolean): Promise<ContextItem | string | undefined> {
  const skills = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: "正在读取 omem 技能…" }, async () => {
    const [shared, mine] = await Promise.allSettled([api.get<Skill[]>("/api/skills"), api.get<{ skills: Skill[] }>("/api/my/skills")]);
    if (shared.status === "rejected" && mine.status === "rejected") throw shared.reason;
    return [...(mine.status === "fulfilled" ? mine.value.skills : []), ...(shared.status === "fulfilled" ? shared.value : [])]
      .filter(s => s.status === "active" && !s.shadowed && s.enabled !== false);
  });
  const picks: (vscode.QuickPickItem & { skill?: Skill })[] = skills.map(skill => ({ label: skill.name, detail: skill.description, skill }));
  if (commands) {
    picks.push({ label: "会话命令", kind: vscode.QuickPickItemKind.Separator });
    for (const [label, description] of [["/help", "全部命令"], ["/status", "会话状态"], ["/summary", "会话摘要"], ["/context", "上下文"]]) picks.push({ label, description });
  }
  if (!picks.length) throw new Error("当前账号没有可用的技能");
  const pick = await vscode.window.showQuickPick(picks, { title: commands ? "使用技能或输入命令" : "使用技能", matchOnDetail: true });
  return pick?.skill ? { kind: "skill", name: pick.skill.name, description: pick.skill.description } : pick?.label;
}

export async function pickAi(backends: Backend[], current: Ai | undefined, modelOnly: boolean): Promise<Ai | null | undefined> {
  let profile = modelOnly && current ? backends.find(b => b.id === current.profile) : undefined;
  if (!profile) {
    const pick = await vscode.window.showQuickPick([
      { label: "自动选择", description: "跟随 omem 的会话设置", id: "" },
      ...backends.map(b => ({ label: b.name, description: b.name !== b.id ? b.id : undefined, id: b.id, picked: current?.profile === b.id })),
    ], { title: "选择后端", matchOnDescription: true });
    if (!pick) return;
    if (!pick.id) return null;
    profile = backends.find(b => b.id === pick.id)!;
  }
  const pick = await vscode.window.showQuickPick([
    { label: "默认模型", model: "" },
    ...profile.models.map(model => ({ label: profile.modelNames?.[model] || model, description: profile.modelNames?.[model] ? model : undefined, model })),
    { label: "输入模型 ID…", model: null },
  ], { title: `${profile.name} · 选择模型`, matchOnDescription: true });
  if (!pick) return;
  const model = pick.model ?? (await vscode.window.showInputBox({ title: `${profile.name} · 模型 ID`, validateInput: v => /^[^\s]{1,256}$/.test(v) ? null : "填入完整的模型 ID" }));
  if (model === undefined) return;
  return { profile: profile.id, ...(model ? { model } : {}) };
}
