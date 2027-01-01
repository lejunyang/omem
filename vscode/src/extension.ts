import * as vscode from "vscode";
import { Api, type Folder, type Run } from "./api";
import { connect, Status } from "./connect";
import { Connection } from "./connection";
import { ChatView } from "./chat-view";
import { activeFolder } from "./project";
import { Current } from "./current";
import { ChangedFiles } from "./changes";
import { Delegate } from "./delegate";
import { Design, DesignItem, OUTSIDE } from "./design";
import { Links, openFolder } from "./links";
import { Progress } from "./progress";
import { RunItem, Runs } from "./runs";
import { Workbench } from "./review";
import { TaskItem, Tasks } from "./tasks";
import { Tours } from "./tour";
import type { Range } from "./tour-data";

/**
 * omem in VS Code (docs/v2/adapters/ide.md): delegations and their progress, review findings on the code,
 * questions and fix points on a selection, starting a fix or a new delegation, and a task-driven
 * delegation's tasks and checkpoints (tasks.ts), and the code tour (tour.ts). Everything goes through omem's HTTP API, as the
 * web page does.
 */
export async function activate(context: vscode.ExtensionContext) {
  const api = new Api(new Connection(context.secrets));
  const status = new Status(api);
  const fail = (e: unknown) => void vscode.window.showErrorMessage(`omem：${(e as Error).message}`);
  const current = new Current(api, context.workspaceState);
  const chat = new ChatView(api, current, context);
  const bench = new Workbench(api, current);
  const runs = new Runs(api, current);
  const changed = new ChangedFiles();
  const tasks = new Tasks(api, current, context.workspaceState, changed);
  const design = new Design(api, current, tasks);
  const tours = new Tours(api, current, tasks);
  bench.noted = () => tours.due();
  const delegate = new Delegate(api, current);
  const progress = new Progress(api, current, () => {
    runs.refresh();
    void bench.load().catch(fail);
    void tasks.load().catch(fail);
    void design.load().catch(fail);
    void tours.load().catch(fail);
  });
  let root: string | undefined;
  current.onDidChange(() => {
    if (root !== current.run?.rounds[0]) {
      root = current.run?.rounds[0];
      void changed.clear();
    }
    void bench.load().catch(fail);
  });

  const cmd = (id: string, fn: (...args: any[]) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, async (...args) => {
      try {
        return await fn(...args);
      } catch (e) {
        fail(e);
      }
    }));
  const runOf = (arg: unknown) => (arg instanceof RunItem ? arg.work?.latestId : typeof arg === "string" ? arg : current.run?.id);
  const openWeb = (runId: string, page = `/runs/${runId}`) => {
    const uri = api.conn.web(page);
    if (uri) void vscode.env.openExternal(uri);
    else void vscode.window.showInformationMessage(`连配对的设备时，网页在本机终端里用 omem peer open ${api.conn.peer} 打开，再到“运行”里找这次交办`);
  };
  const started = async (run: Run, what: string) => {
    const pick = await vscode.window.showInformationMessage(`${what}：${run.title}`, "看过程", "在网页中查看");
    if (pick === "看过程") progress.output.show(true);
    if (pick === "在网页中查看") openWeb(run.id);
  };

  context.subscriptions.push(
    status,
    chat,
    vscode.window.registerTreeDataProvider("omem.chatTree", chat.tree),
    vscode.window.registerWebviewViewProvider("omem.chat", chat),
    bench,
    progress,
    tours,
    vscode.window.registerTreeDataProvider("omem.runs", runs),
    vscode.window.registerTreeDataProvider("omem.review", bench),
    vscode.window.registerTreeDataProvider("omem.tasks", tasks),
    vscode.window.registerTreeDataProvider("omem.design", design),
    vscode.window.createTreeView("omem.changes", { treeDataProvider: changed, showCollapseAll: true }),
    vscode.workspace.registerTextDocumentContentProvider("omem-rev", tasks),
    vscode.languages.registerCodeLensProvider({ language: "markdown" }, delegate),
    vscode.workspace.onDidChangeWorkspaceFolders(() => void reconnect()),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (["connection", "url", "port", "peer", "home", "sshHost"].some((k) => e.affectsConfiguration(`omem.${k}`))) void reconnect();
    }),
  );

  // A changed connection: check it, then everything shown comes from the new omem.
  let connecting = 0;
  const reconnect = async (refresh = false) => {
    const id = ++connecting;
    if (!refresh) await current.reset();
    if (id !== connecting) return;
    const ok = await status.check();
    if (id !== connecting) return;
    if (!ok) return current.reset();
    try {
      await current.detect(refresh ? current.project?.folder : activeFolder(), refresh);
    } catch (e) {
      if (id !== connecting) return;
      if (!refresh || !current.project) await current.reset();
      fail(e);
    }
  };
  cmd("omem.connect", async () => {
    await connect(api, status);
    await reconnect(true);
  });
  const showWork = async (view = "omem.runs") => {
    await vscode.commands.executeCommand("setContext", "omem.inWork", true);
    runs.refresh();
    await vscode.commands.executeCommand(view + ".focus");
  };
  cmd("omem.showWork", () => showWork());
  cmd("omem.showChat", () => chat.show());
  cmd("omem.retryChat", () => chat.simpleMode(false));
  cmd("omem.newChat", async () => { await chat.show(); await chat.session?.open(); });
  cmd("omem.history", async () => { await chat.show(); await chat.history(); });
  cmd("omem.addSelection", () => chat.addSelection());
  cmd("omem.addFile", async (uri?: vscode.Uri, selected?: vscode.Uri[]) => {
    const file = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!file) return;
    await chat.show();
    await chat.addFiles(selected?.length ? selected : [file]);
  });
  cmd("omem.project", () => current.choose());
  cmd("omem.refresh", () => reconnect(true));
  cmd("omem.setToken", async () => {
    const token = await vscode.window.showInputBox({ title: `${api.conn.describe()} 的访问令牌`, prompt: "omem 所在机器上运行 omem user token 得到；留空则删除", password: true, ignoreFocusOut: true });
    if (token === undefined) return;
    await api.conn.setToken(token.trim() || null);
    await reconnect();
  });
  cmd("omem.showRun", async (arg) => {
    const id = runOf(arg);
    if (!id) return;
    await current.select(id);
    await showWork("omem.review");
  });
  cmd("omem.openRunFolder", async (arg) => {
    const id = runOf(arg);
    if (!id) return;
    await current.work(id);
    const { folders } = await api.get<{ folders: Folder[] }>(`/api/runs/${id}/folders`);
    if (!folders.length) return void vscode.window.showWarningMessage("这次交办的工作区已经释放了");
    await openFolder(api, folders);
  });
  cmd("omem.openWeb", async (arg) => {
    const id = runOf(arg);
    if (id) { await current.work(id); openWeb(id); }
  });
  cmd("omem.showProgress", () => progress.output.show(true));
  cmd("omem.reveal", async (uri: vscode.Uri, line: number, thread?: vscode.CommentThread) => {
    const editor = await vscode.window.showTextDocument(uri, { preserveFocus: false });
    const pos = new vscode.Position(line, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    if (thread) thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
  });

  // Questions and fix points on a selection: a thread on it, typed into and sent from there.
  cmd("omem.askSelection", () => {
    const editor = vscode.window.activeTextEditor;
    if (editor) bench.startThread(editor);
  });
  cmd("omem.fixSelection", () => {
    const editor = vscode.window.activeTextEditor;
    if (editor) bench.startThread(editor);
  });
  cmd("omem.thread.ask", (reply: vscode.CommentReply) => bench.ask(reply));
  cmd("omem.thread.fixPoint", (reply: vscode.CommentReply) => bench.fixPoint(reply));
  cmd("omem.thread.delete", (arg) => bench.deleteThread(arg));

  for (const d of ["fix", "later", "wontfix"] as const)
    cmd(`omem.finding.${d}`, async (arg) => {
      const ft = bench.findingOf(arg);
      if (ft) await bench.decide(ft, d);
    });
  cmd("omem.finding.clear", async (arg) => {
    const ft = bench.findingOf(arg);
    if (ft) await bench.decide(ft, null);
  });
  cmd("omem.startFix", async () => {
    const next = await bench.startFix();
    if (!next) return;
    await current.advance(next);
    runs.refresh();
    await started(next, "已开始修改");
  });

  // A task-driven delegation's tasks and checkpoints (docs/v2/loops/coding/coding-loop.md).
  const taskOf = (arg: unknown) => (arg instanceof TaskItem && arg.node.kind === "task" ? arg.node.task : null);
  const cpOf = (arg: unknown) => (arg instanceof TaskItem && arg.node.kind === "checkpoint" ? arg.node.cp : null);
  cmd("omem.task.diff", async (arg) => {
    const t = taskOf(arg);
    if (t) await tasks.showChanges(`T${t.seq} ${t.title} 的改动`, `tasks=${t.seq}`);
  });
  cmd("omem.task.answer", async (arg) => { const t = taskOf(arg); if (t) await tasks.answer(t); });
  cmd("omem.task.reopen", async (arg) => { const t = taskOf(arg); if (t) await tasks.reopen(t); });
  cmd("omem.task.drop", async (arg) => { const t = taskOf(arg); if (t) await tasks.drop(t); });
  cmd("omem.task.revert", async (arg) => { const t = taskOf(arg); if (t) await tasks.revert(t, false); });
  cmd("omem.task.revertRedo", async (arg) => { const t = taskOf(arg); if (t) await tasks.revert(t, true); });
  cmd("omem.task.add", () => tasks.add());
  cmd("omem.work.pause", () => tasks.pause(true));
  cmd("omem.work.resume", () => tasks.pause(false));
  cmd("omem.work.sinceViewed", () => tasks.sinceViewed());
  cmd("omem.work.compareBase", () => tasks.compareBase());
  // Everything a work changed as it stands, uncommitted edits too: for any delegation, also one an
  // outside Agent codes and has not handed in, and a branch review.
  cmd("omem.work.changes", async (arg) => {
    const id = arg instanceof RunItem ? arg.work?.latestId : undefined;
    if (id && !current.run?.rounds.includes(id)) await current.select(id);
    if (!current.run) return void vscode.window.showInformationMessage("先在“交办”里选一个交办");
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "正在读这次交办的改动…" }, () => tasks.showChanges(`${current.run!.title} 的全部改动`, "work=1", true));
  });
  // The design the work is based on: the part of the change under one decision, or one file of it.
  cmd("omem.design.diff", async (arg) => {
    const n = arg instanceof DesignItem ? arg.node : null;
    if (n?.kind === "decision") await design.showDecision(n.d.id);
    else if (n?.kind === "outside") await design.showDecision(OUTSIDE);
    else if (n?.kind === "file") await design.showDecision(n.decision, n.file);
  });
  cmd("omem.design.openWeb", () => {
    if (!design.data) return;
    const uri = api.conn.web(`/design/${design.data.id}`);
    if (uri) void vscode.env.openExternal(uri);
    else void vscode.window.showInformationMessage(`连配对的设备时，网页在本机终端里用 omem peer open ${api.conn.peer} 打开，再到“方案”里找《${design.data.title}》`);
  });
  // The code tour: read here a piece at a time; the background and where the notes go are on the web page.
  cmd("omem.tour.open", (key: string) => tours.open(key));
  cmd("omem.tour.range", (range: Range) => tours.diff(range, "可以略读"));
  cmd("omem.tour.next", (arg) => tours.move(1, arg));
  cmd("omem.tour.previous", (arg) => tours.move(-1, arg));
  cmd("omem.tour.read", (arg) => tours.read(arg, true));
  cmd("omem.tour.unread", (arg) => tours.read(arg, false));
  cmd("omem.tour.try", (arg) => tours.tryWithout(arg));
  cmd("omem.tour.offer", (key, index) => tours.offer(key, index));
  cmd("omem.tour.ask", (reply: vscode.CommentReply) => tours.ask(tours.keyOf(reply), reply.text));
  cmd("omem.tour.fix", (reply: vscode.CommentReply) => tours.note(tours.keyOf(reply), "fix", reply.text));
  cmd("omem.tour.toAuthor", (reply: vscode.CommentReply) => tours.note(tours.keyOf(reply), "ask", reply.text));
  cmd("omem.tour.removeNote", (arg) => tours.remove(arg));
  cmd("omem.tour.keep", (arg) => tours.keep(arg, true));
  cmd("omem.tour.unkeep", (arg) => tours.keep(arg, false));
  cmd("omem.tour.write", () => tours.write());
  cmd("omem.tour.web", async (step?: unknown) => {
    const run = current.run;
    if (!run) return;
    // The page opens where this reader is.
    if (typeof step === "string" && tours.data?.tour) await tours.change({ do: "step", step });
    openWeb(run.id, `/code/${run.rounds[0]}?tab=tour`);
  });
  cmd("omem.changes.openAll", () => changed.openAll());
  cmd("omem.changes.clear", () => changed.clear());
  cmd("omem.checkpoint.step", async (arg) => {
    const c = cpOf(arg);
    if (c) await tasks.showChanges(`检查点 ${c.seq}：${c.label}`, `from=${c.seq - 1}&to=${c.seq}`);
  });
  cmd("omem.checkpoint.since", async (arg) => {
    const c = cpOf(arg);
    if (c) await tasks.showChanges(`检查点 ${c.seq} 以后到现在`, `from=${c.seq}`);
  });
  cmd("omem.checkpoint.back", async (arg) => {
    const c = cpOf(arg);
    if (c) await tasks.backTo(c);
  });

  cmd("omem.delegate", () => delegate.open());
  cmd("omem.quoteToTask", () => {
    const editor = vscode.window.activeTextEditor;
    if (editor) return delegate.quote(editor);
  });
  cmd("omem.submitTask", async (uri?: vscode.Uri) => {
    const run = await delegate.submit(uri);
    if (!run) return;
    runs.refresh();
    await current.select(run.id);
    await showWork();
    await started(run, "已交办");
  });

  const links = new Links(api, current, tours, context.globalState, (view) => showWork(view));
  context.subscriptions.push(vscode.window.registerUriHandler(links));
  await (links.ready = reconnect());
  void links.resume().catch(fail);
  return { api, status, current, chat, bench, runs, delegate, tasks, changed, design, tours, links };
}

export function deactivate() {}
