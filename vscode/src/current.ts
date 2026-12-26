import * as vscode from "vscode";
import type { Api, Folder, Run, RunAt } from "./api";
import { activeFolder, belongs, identify, norm, type Project, type Work } from "./project";

/** One project per sidebar. Selecting a review cannot change the project of a chat. */
export class Current {
  run: RunAt | null = null;
  folders: Folder[] = [];
  private info?: Awaited<ReturnType<typeof identify>>;
  private generation = 0;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly projectChanged = new vscode.EventEmitter<Project | undefined>();
  readonly onDidChangeProject = this.projectChanged.event;

  private readonly api: Api;
  private readonly state: vscode.Memento;

  constructor(api: Api, state: vscode.Memento) {
    this.api = api;
    this.state = state;
  }

  get project() {
    return this.info?.project;
  }

  async reset() {
    ++this.generation;
    this.info = undefined;
    this.projectChanged.fire(undefined);
    await this.commit(null, []);
  }

  async detect(folder = this.project?.folder ?? activeFolder(), refresh = false) {
    const generation = ++this.generation;
    const found = await identify(this.api, this.state, folder);
    if (generation !== this.generation) return;
    const changed = found.project.key !== this.project?.key;
    this.info = found;
    this.projectChanged.fire(found.project);
    if (!changed && refresh && this.run) return this.select(this.run.id);
    await this.commit(found.project.checkout ?? null, found.folders);
  }

  async choose() {
    const info = this.info;
    if (!info) return vscode.commands.executeCommand("omem.connect");
    const roots = vscode.workspace.workspaceFolders ?? [];
    const { space, folder, manual } = info.project;
    const picks: (vscode.QuickPickItem & { root?: vscode.WorkspaceFolder; bind?: string })[] = [];
    if (roots.length > 1) {
      picks.push({ label: "工作区文件夹", kind: vscode.QuickPickItemKind.Separator });
      for (const root of roots) picks.push({ label: root.name, description: root === folder ? "当前项目" : undefined, root });
    }
    if (manual && folder) {
      picks.push({ label: "为这个文件夹指定仓库空间", kind: vscode.QuickPickItemKind.Separator });
      for (const s of info.repos) picks.push({ label: s.name, description: s.id, bind: s.id });
      if (space) picks.push({ label: "取消指定，使用个人空间对话", bind: "" });
    }
    if (!picks.some((p) => !p.kind)) {
      void vscode.window.showInformationMessage(space ? `当前项目已关联 ${space.name}（${space.id}）` :
        folder ? "没有可选的仓库空间，在 omem 的空间设置里关联仓库后刷新。" : "请先在 VS Code 打开项目文件夹。");
      return;
    }
    const pick = await vscode.window.showQuickPick(picks, { title: `当前项目 · ${folder?.name ?? "未打开文件夹"}`, matchOnDescription: true });
    if (!pick || info !== this.info) return;
    if (pick.bind !== undefined) await this.state.update(info.binding, pick.bind || undefined);
    await this.detect(pick.root ?? folder);
  }

  /** Recheck on open, even for ids from commands and stale tree items. */
  async work(id: string) {
    const project = this.project;
    const space = project?.space?.id;
    if (!space) throw new Error("先为当前项目选择仓库空间");
    const work = await this.api.get<Work & { roundList: { id: string; status: string }[] }>(`/api/code-works/${encodeURIComponent(id)}`);
    if (this.project !== project || !belongs(work, space)) throw new Error("这次交办不属于当前项目");
    return work;
  }

  async select(runId: string) {
    const generation = ++this.generation;
    const work = await this.work(runId);
    const last = work.roundList.at(-1)!;
    const run: RunAt = { id: last.id, rounds: work.roundList.map((r) => r.id), title: work.title, status: last.status, space: work.spaceId, folder: "work" };
    await this.open(run, generation);
  }

  async advance(next: Run) {
    if (!this.run || next.input.continueFrom !== this.run.rounds[0]) return;
    await this.open({ ...this.run, id: next.id, rounds: [...this.run.rounds, next.id], title: next.title, status: next.status }, ++this.generation);
  }

  private async open(run: RunAt, generation: number) {
    const { folders } = await this.api.get<{ folders: Folder[] }>(`/api/runs/${run.id}/folders`);
    if (generation !== this.generation) throw new Error("当前项目或交办已切换");
    await this.commit({ ...run, folder: folders[0]?.kind ?? "work" }, folders);
  }

  private async commit(run: RunAt | null, folders: Folder[]) {
    this.run = run;
    this.folders = folders;
    this.changed.fire();
    await Promise.all([
      vscode.commands.executeCommand("setContext", "omem.hasRun", !!run),
      vscode.commands.executeCommand("setContext", "omem.hasProject", !!this.project?.space),
    ]);
  }

  /** Whether a file is inside one of the delegation's folders. */
  contains(uri: vscode.Uri) {
    const at = this.api.conn.path(uri);
    if (!at) return false;
    const p = norm(at);
    return this.folders.some((f) => p.startsWith(norm(f.path) + "/") || p === norm(f.path));
  }

  /** Where a path from a review (relative; with several repositories, maybe prefixed by the space id) is here. */
  async resolve(file: string): Promise<vscode.Uri | null> {
    const rel = file.replace(/\\/g, "/").replace(/^\.?\//, "");
    const head = rel.split("/")[0];
    const at = (f: Folder, r: string) => {
      const root = this.api.conn.uri(f.path);
      return root ? [vscode.Uri.joinPath(root, r)] : [];
    };
    const candidates = [...this.folders.filter((f) => f.space === head).flatMap((f) => at(f, rel.slice(head.length + 1))), ...this.folders.flatMap((f) => at(f, rel))];
    for (const uri of candidates) {
      try {
        await vscode.workspace.fs.stat(uri);
        return uri;
      } catch {}
    }
    return null;
  }

  /** A file's path as the delegation names it, for questions and fix points. */
  relative(uri: vscode.Uri) {
    const at = this.api.conn.path(uri);
    const p = at ? norm(at) : "";
    const f = at ? this.folders.find((x) => p.startsWith(norm(x.path) + "/")) : undefined;
    if (!at || !f) return vscode.workspace.asRelativePath(uri);
    // norm only changes case and slashes: the same length cuts the original.
    const rel = at.replace(/\\/g, "/").slice(norm(f.path).length + 1);
    return this.folders.length > 1 ? `${f.space}/${rel}` : rel;
  }
}
