import * as vscode from "vscode";
import type { Api } from "./api";
import type { Current } from "./current";
import { belongs, type Work } from "./project";

/** Ask for this project's delegations, already grouped by work, including later rounds and multi-repo work. */
export class Runs implements vscode.TreeDataProvider<RunItem> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly api: Api, private readonly current: Current) {
    current.onDidChange(() => this.refresh());
  }

  refresh() {
    this.changed.fire();
  }

  getTreeItem(e: RunItem) {
    return e;
  }

  async getChildren(): Promise<RunItem[]> {
    const project = this.current.project;
    const space = project?.space?.id;
    if (!space) return [];
    try {
      const works = await this.api.get<Work[]>(`/api/code-works?space=${encodeURIComponent(space)}&ended=true&limit=100`);
      if (this.current.project !== project) return [];
      // The web API includes child spaces too. Here the exact repository must participate.
      return works.filter((w) => belongs(w, space)).map((w) => new RunItem(w, !!this.current.run?.rounds.includes(w.rootId)));
    } catch (e) {
      if (!this.api.reachable || this.current.project !== project) return [];
      const item = new RunItem(null, false);
      item.label = (e as Error).message;
      return [item];
    }
  }
}

export class RunItem extends vscode.TreeItem {
  constructor(readonly work: Work | null, here: boolean) {
    super(work?.title ?? "", vscode.TreeItemCollapsibleState.None);
    if (!work) {
      this.iconPath = new vscode.ThemeIcon("error");
      return;
    }
    const { stage, rounds } = work;
    this.description = [here && "● 当前", rounds > 1 && `第 ${rounds} 轮`, stage.text].filter(Boolean).join(" · ");
    this.tooltip = `${work.title}\n${stage.text} · ${new Date(work.updatedAt).toLocaleString()}`;
    this.iconPath = new vscode.ThemeIcon(stage.group === "active" ? "sync~spin" : stage.cls === "danger" ? "error" : stage.group === "ended" ? "check-all" : "git-pull-request");
    this.contextValue = "run-folder";
    this.command = { command: "omem.showRun", title: "看评审", arguments: [this] };
  }
}
