import * as vscode from "vscode";
import { askSshHost } from "./connect";
import type { Api, Folder } from "./api";
import type { Current } from "./current";
import type { Tours } from "./tour";

const PENDING = "omem.openTour";
type Pending = { run: string; key: string; at: number };

/**
 * `<editor>://omem.omem-vscode/tour?run=<work>&key=<piece>`: “在编辑器里看” on the web page's tour. The editor
 * hands it to whichever window was used last. That window opens the piece when it has the work's
 * project; otherwise it offers to open the work's folder, and the window that comes up goes on from there.
 * Any page can make such a link, so it only ever shows code: nothing is asked, marked or sent by it.
 */
export class Links implements vscode.UriHandler {
  /** The connection and project are known: until then a link waits. */
  ready: Promise<unknown> = Promise.resolve();

  constructor(private readonly api: Api, private readonly current: Current, private readonly tours: Tours, private readonly state: vscode.Memento, private readonly show: (view: string) => Promise<unknown>) {}

  async handleUri(uri: vscode.Uri) {
    const q = new URLSearchParams(uri.query), run = q.get("run") ?? "", key = q.get("key") ?? "";
    if (uri.path !== "/tour" || !/^[\w-]{1,80}$/.test(run) || !/^[0-9a-f]{12}$/.test(key)) return void vscode.window.showWarningMessage("omem：这个链接认不出来");
    try {
      await this.ready;
      await this.open(run, key);
    } catch (e) {
      void vscode.window.showErrorMessage(`omem：${(e as Error).message}`);
    }
  }

  private async open(run: string, key: string) {
    if (!this.current.run?.rounds.includes(run)) {
      try {
        await this.current.select(run);
      } catch (e) {
        if (!this.api.reachable) throw e;
        return this.elsewhere(run, key);
      }
    }
    await this.tours.load();
    await this.show("omem.tour");
    await this.tours.open(key);
  }

  private async elsewhere(run: string, key: string) {
    const { folders } = await this.api.get<{ folders: Folder[] }>(`/api/runs/${run}/folders`);
    if (!folders.length) return void vscode.window.showWarningMessage("这次交办的工作区已经释放了：先打开它的仓库，再从网页点一次");
    const pick = await vscode.window.showInformationMessage("这段代码不在这个窗口的项目里，打开它的工作区接着看？", "打开工作区");
    if (!pick) return;
    await this.state.update(PENDING, { run, key, at: Date.now() } satisfies Pending);
    if (!await openFolder(this.api, folders)) await this.state.update(PENDING, undefined);
  }

  /** In the window a link had opened: go on to the piece it was about. */
  async resume() {
    const p = this.state.get<Pending>(PENDING);
    if (!p || !this.current.run?.rounds.includes(p.run)) return;
    await this.state.update(PENDING, undefined);
    if (Date.now() - p.at < 5 * 60_000) await this.open(p.run, p.key);
  }
}

/** Open a delegation's folder in a window of its own, over Remote-SSH when omem is on another machine. */
export async function openFolder(api: Api, folders: Folder[]): Promise<boolean> {
  const f = folders.length === 1 ? folders[0] : (await vscode.window.showQuickPick(folders.map((x) => ({ label: x.space, description: x.path, f: x })), { title: "打开哪个仓库" }))?.f;
  if (!f) return false;
  let uri = api.conn.uri(f.path);
  if (!uri && (await askSshHost(true))) uri = api.conn.uri(f.path);
  if (!uri) {
    void vscode.window.showWarningMessage(`工作区在 omem 那台机器上（${f.path}），要填 SSH 主机名才能用 Remote-SSH 打开`);
    return false;
  }
  await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: !!vscode.workspace.workspaceFolders?.length });
  return true;
}
