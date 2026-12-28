import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as vscode from "vscode";
import type { Api } from "./api";
import type { Current } from "./current";
import { type Options, editorInfo, fileItem, pickAi, pickSkill, projectFiles, readFileItem, snippet } from "./chat-input";
import { ChatTree } from "./chat-tree";
import { ChatSession } from "./chat-session";
import { inProject } from "./project";

export class ChatView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private epoch = 0;
  private simple = false;
  private timer?: NodeJS.Timeout;
  readonly tree: ChatTree = new ChatTree((type, data) => this.receive({ type, epoch: this.epoch, ...data }));
  private readonly listeners: vscode.Disposable[];
  private readonly sessions = new Map<string, ChatSession>();
  private readonly api: Api;
  private readonly current: Current;
  private readonly context: vscode.ExtensionContext;
  session?: ChatSession;

  constructor(api: Api, current: Current, context: vscode.ExtensionContext) {
    this.api = api;
    this.current = current;
    this.context = context;
    this.listeners = [
      current.onDidChangeProject(() => this.sync()),
      vscode.window.onDidChangeActiveTextEditor(() => this.render("draft")),
      vscode.window.onDidChangeTextEditorSelection(e => {
        if (e.textEditor === vscode.window.activeTextEditor) this.render("editor");
      }),
    ];
  }

  dispose() {
    clearTimeout(this.timer);
    this.tree.dispose();
    this.clearSessions();
    for (const d of this.listeners) d.dispose();
  }

  private clearSessions() {
    for (const s of this.sessions.values()) s.dispose();
    this.sessions.clear();
    this.session = undefined;
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    const web = view.webview;
    web.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = randomBytes(18).toString("base64");
    const resource = (name: string) => web.asWebviewUri(vscode.Uri.joinPath(media, name)).toString();
    // A blocked webview never sends ready, even though the extension host activated.
    const watch = () => {
      clearTimeout(this.timer);
      if (vscode.env.uiKind !== vscode.UIKind.Web || !view.visible) return;
      view.description = "正在加载对话…";
      this.timer = setTimeout(() => {
        if (this.view === view && view.visible) void this.simpleMode(true);
      }, 5000);
    };
    watch();
    const listen = web.onDidReceiveMessage(message => {
      if (this.view !== view || this.simple) return;
      if (message?.type === "ready") {
        clearTimeout(this.timer);
        view.description = undefined;
      }
      const before = this.session;
      void this.receive(message).catch(e => { if (before === this.session) this.error(e); });
    });
    view.onDidDispose(() => {
      listen.dispose();
      if (this.view === view) { clearTimeout(this.timer); this.view = undefined; }
    });
    view.onDidChangeVisibility(() => {
      if (this.view !== view || this.simple) return;
      watch();
      if (view.visible) this.sync();
    });
    web.html = readFileSync(vscode.Uri.joinPath(media, "chat.html").fsPath, "utf8")
      .replaceAll("{{nonce}}", nonce).replaceAll("{{csp}}", web.cspSource)
      .replace("{{css}}", resource("chat.css")).replace("{{js}}", resource("chat.js"));
  }

  private sync(requested = false) {
    const project = this.current.project;
    if (!project || project.key !== this.session?.project.key) {
      ++this.epoch;
      // A root switch keeps each root's draft separate. A connection reset invalidates every
      // outstanding request, including background streams from a different root.
      if (!project || (this.session && project.user !== this.session.project.user)) this.clearSessions();
      this.session = project ? this.sessions.get(project.key) : undefined;
    }
    if (project && this.session) this.session.project = project;
    if (project && !this.session && (requested || this.view || this.simple)) {
      const session = this.session = new ChatSession(this.api, project, this.context.workspaceState, part => {
        if (this.session === session) this.render(part);
      });
      this.sessions.set(project.key, session);
      void session.init().catch(e => { if (session === this.session) this.error(e); });
    }
    this.render();
  }

  private post(data: Record<string, unknown>) {
    if (this.view?.visible) void this.view.webview.postMessage({ ...data, epoch: this.epoch });
  }

  private render(part?: "live" | "draft" | "history" | "editor") {
    if (this.simple) return this.tree.refresh(this.session);
    if (!this.view?.visible) return;
    const s = this.session;
    if (!s) return this.post({ type: "offline" });
    if (part === "live") return this.post({ type: part, live: s.live });
    if (part === "editor") return this.post({ type: part, editor: editorInfo(s.project) });
    const history = s.history.slice(0, 3).map(({ id, title, updated_at }) => ({ id, title, updated_at }));
    if (part === "history") return this.post({ type: part, history, listing: s.listing, error: s.error });
    const { ai, items, text, includeFile } = s.draft;
    const backend = s.options?.backends.find(b => b.id === ai?.profile);
    this.post({
      type: part ?? "state", id: s.id, pending: s.pending, error: s.error, notice: s.notice, sending: s.sending, stopping: s.stopping, loading: s.loading,
      editor: editorInfo(s.project), folder: s.project.folder?.name, space: s.project.space?.name,
      server: this.api.conn.describe(), includeFile, text,
      items: items.map(i => i.kind === "file" ? { kind: i.kind, name: i.name, preview: i.preview, size: i.bytes.byteLength } : i),
      backend: backend?.name ?? ai?.profile ?? null, model: ai?.model ? backend?.modelNames?.[ai.model] || ai.model : null,
      ...(part ? {} : { messages: s.messages.slice(-s.visible), earlier: s.messages.length > s.visible, live: s.live, history, listing: s.listing }),
    });
  }

  private error(e: unknown) {
    if (this.session) {
      this.session.error = (e as Error).message;
      this.render("draft");
    }
  }

  async simpleMode(on: boolean) {
    clearTimeout(this.timer);
    this.simple = on;
    if (!on) this.tree.refresh();
    await vscode.commands.executeCommand("setContext", "omem.simpleChat", on);
    this.sync(true);
  }

  async show() {
    this.sync(true);
    await vscode.commands.executeCommand("setContext", "omem.inWork", false);
    await vscode.commands.executeCommand(this.simple ? "omem.chatTree.focus" : "omem.chat.focus");
    this.sync();
    this.post({ type: "focus" });
  }

  async addSelection() {
    const project = this.current.project;
    if (!project) return this.show();
    const item = snippet(project);
    await this.show();
    if (this.session?.project.key === project.key) this.session.add(item);
  }

  async addFiles(uris: vscode.Uri[]) {
    const s = this.session;
    if (!s) return;
    const draft = s.draft;
    for (const uri of uris) {
      if (s !== this.session || draft !== s.draft) return;
      const item = await readFileItem(s.project, uri);
      if (draft === s.draft) s.add(item);
    }
  }

  async history() {
    const s = this.session;
    if (!s) return;
    await s.list();
    if (s !== this.session) return;
    if (!s.history.length) return void vscode.window.showInformationMessage(s.error || "这个项目还没有对话");
    const pick = await vscode.window.showQuickPick(s.history.map(c => ({
      label: c.title, description: new Date(c.updated_at).toLocaleString(), id: c.id,
    })), { title: "项目对话记录", placeHolder: "搜索对话标题" });
    if (pick && s === this.session) await s.open(pick.id);
  }

  private async receive(m: Record<string, unknown>) {
    if (!m || typeof m.type !== "string") return;
    if (m.type === "ready") return this.sync();
    if (m.epoch !== this.epoch) return;
    switch (m.type) {
      case "connect": return vscode.commands.executeCommand("omem.connect");
      case "refresh": return vscode.commands.executeCommand("omem.refresh");
      case "work": return vscode.commands.executeCommand("omem.showWork");
      case "project": return this.current.choose();
    }
    const s = this.session;
    if (!s) return;
    const draft = s.draft;
    if (m.type === "draft" && typeof m.text === "string" && !s.sending) {
      draft.text = m.text;
      return;
    }
    if (m.type === "copy" && typeof m.text === "string") return vscode.env.clipboard.writeText(m.text);
    if (m.type === "stop") return s.stop();
    if (m.type === "web" && s.id) {
      const url = this.api.conn.web(`/ask/${encodeURIComponent(s.id)}`);
      if (url && ["http", "https"].includes(url.scheme)) await vscode.env.openExternal(url);
      else void vscode.window.showInformationMessage(`运行 omem peer open ${this.api.conn.peer}，到问答里查看这段对话。`);
      return;
    }
    if (m.type === "image" && typeof m.message === "string" && typeof m.index === "number") {
      const file = s.messages.find(row => row.id === m.message)?.files?.[m.index];
      if (file?.kind !== "image" || !/^[a-f0-9]{16}\.(png|jpe?g|gif|webp|bmp)$/.test(file.name)) return;
      const id = s.id;
      const res = await this.api.response("/api/files/" + file.name, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok || !res.body || Number(res.headers.get("content-length")) > 50 * 1024 * 1024) {
        await res.body?.cancel();
        throw new Error("无法打开图片，请检查连接和附件权限");
      }
      const bytes = await res.arrayBuffer();
      if (s === this.session && id === s.id) this.post({ type: "image", bytes, name: file.filename, mime: "image/" + file.name.split(".").pop()!.replace("jpg", "jpeg") });
      return;
    }
    if (s.sending) return;
    switch (m.type) {
      case "send":
        if (typeof m.text !== "string" || s.live) return;
        if (!vscode.workspace.isTrusted) {
          const ok = await vscode.window.showWarningMessage(`这个工作区尚未受信任。将消息和所选资料发送到 ${this.api.conn.describe()}？`, { modal: true }, "发送");
          if (!ok || this.session !== s || draft !== s.draft) return;
        }
        return s.send(m.text);
      case "new": return s.open();
      case "earlier":
        s.visible += 30;
        return this.render();
      case "history": return this.history();
      case "open":
        if (typeof m.id === "string" && s.history.some(c => c.id === m.id)) await s.open(m.id);
        return;
      case "retry":
        s.error = "";
        if (s.id) return s.open(s.id);
        await s.init();
        return;
      case "dismiss":
        s.notice = "";
        s.error = "";
        break;
      case "remove":
        if (Number.isInteger(m.index) && Number(m.index) >= 0) draft.items.splice(Number(m.index), 1);
        break;
      case "toggleFile":
        draft.includeFile = !draft.includeFile;
        break;
      case "selection":
        s.add(snippet(s.project));
        break;
      case "current": {
        const uri = vscode.window.activeTextEditor?.document.uri;
        if (!uri || !inProject(s.project, uri)) throw new Error("先在当前项目打开一个文件");
        await this.addFiles([uri]);
        break;
      }
      case "file":
      case "attachment": {
        const uris = m.type === "file" ? await projectFiles(s.project) : await vscode.window.showOpenDialog({
          title: "添加图片或附件", canSelectMany: true, canSelectFolders: false, openLabel: "添加到对话",
        });
        if (uris && this.session === s && draft === s.draft) await this.addFiles(uris);
        break;
      }
      case "drop": {
        if (typeof m.name !== "string" || !(m.bytes instanceof ArrayBuffer)) throw new Error("读取文件失败，请点回形针添加");
        const name = m.name.split(/[\\/]/).at(-1)?.slice(-200) || "附件";
        s.add(fileItem(name, new Uint8Array(m.bytes), typeof m.mime === "string" ? m.mime : ""));
        break;
      }
      case "skill":
      case "slash": {
        const result = await pickSkill(this.api, m.type === "slash");
        if (this.session !== s || draft !== s.draft) return;
        if (typeof result === "string") this.post({ type: "insert", text: result + " " });
        else if (result) s.add(result);
        else if (m.type === "slash") this.post({ type: "insert", text: "/" });
        break;
      }
      case "backend":
      case "model": {
        const options = s.options ?? await this.api.get<Options>("/api/ask/options");
        const pick = await pickAi(options.backends, draft.ai, m.type === "model");
        if (pick !== undefined && this.session === s && draft === s.draft) {
          s.options = options;
          draft.ai = pick ?? undefined;
        }
        break;
      }
      default: return;
    }
    if (s === this.session && draft === s.draft) {
      this.render("draft");
      this.post({ type: "focus" });
    }
  }
}
