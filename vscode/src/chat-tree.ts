import * as vscode from "vscode";
import { editorInfo } from "./chat-input";
import type { ChatSession } from "./chat-session";

/** Native controls for browsers that cannot start VS Code's webview. No HTML or command links from messages. */
export class ChatTree implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly actions = new Map<number, () => unknown>();
  private next = 0;
  private session?: ChatSession;
  private readonly output = vscode.window.createOutputChannel("omem 项目对话");
  private readonly act: (type: string, data?: Record<string, unknown>) => Promise<unknown>;
  private readonly click: vscode.Disposable;

  constructor(act: ChatTree["act"]) {
    this.act = act;
    this.click = vscode.commands.registerCommand("omem.chatAction", async (id: number) => {
      try { await this.actions.get(id)?.(); }
      catch (e) { void vscode.window.showErrorMessage(`omem：${(e as Error).message}`); }
    });
  }

  dispose() {
    this.click.dispose();
    this.changed.dispose();
    this.output.dispose();
  }

  refresh(session?: ChatSession) {
    if (session !== this.session) this.output.clear();
    this.session = session;
    this.actions.clear();
    this.changed.fire();
  }

  getTreeItem(item: vscode.TreeItem) { return item; }

  getChildren() {
    this.actions.clear();
    const rows: vscode.TreeItem[] = [];
    const add = (label: string, icon: string, action?: () => unknown, description?: string) => {
      const item = new vscode.TreeItem(label);
      item.iconPath = new vscode.ThemeIcon(icon);
      item.description = description;
      if (action) {
        const id = ++this.next;
        this.actions.set(id, action);
        item.command = { title: label, command: "omem.chatAction", arguments: [id] };
      }
      rows.push(item);
      return item;
    };
    const show = (text: string) => { this.output.replace(text); this.output.show(true); };
    const s = this.session;
    add("简版对话", "info", undefined, "网页面板未加载").tooltip = "通过 HTTPS 或 localhost 打开后，可点右上角重试完整对话。";
    if (!s) {
      add("连接 omem…", "plug", () => this.act("connect"));
      add("重新连接", "refresh", () => this.act("refresh"));
      return rows;
    }
    add(s.project.space?.name || s.project.folder?.name || "个人空间", "folder", () => this.act("project"));
    if (s.error) add(s.error, "error", () => this.act("retry"), "重试").tooltip = s.error;
    if (s.notice) add(s.notice, "info", () => this.act("dismiss")).tooltip = s.notice;
    if (s.pending) add("有问题待处理", "question", () => this.act("web")).tooltip = s.pending;
    const draft = s.draft;
    if (s.live) add(s.stopping ? "正在停止…" : "停止回答", "debug-stop", () => this.act("stop"), s.live.phase);
    else if (s.loading || s.sending) add(s.loading ? "正在打开对话…" : "正在发送…", "loading~spin");
    else add(s.id ? "继续提问…" : "提问…", "comment", async () => {
      const text = await vscode.window.showInputBox({
        title: "向 omem 提问", prompt: "按 Enter 发送到当前项目对话", value: draft.text, ignoreFocusOut: true,
      });
      if (text !== undefined && s === this.session && draft === s.draft) await this.act("send", { text });
    }, draft.text);
    const reply = (label: string, text: string) => {
      add(label, "comment-discussion", () => show(text), text.slice(0, 100).replace(/\s+/g, " ")).tooltip = "点此查看全文";
    };
    if (s.live?.text) reply("正在回答", s.live.text);
    for (const msg of s.messages.slice(-4).reverse()) reply(msg.role === "user" ? "你" : "omem", msg.text);
    add("对话记录", "history", () => this.act("history"));
    add("查看项目交办", "git-pull-request", () => this.act("work"));
    const editor = editorInfo(s.project);
    if (editor.file) add(editor.file, draft.includeFile ? "check" : "circle-outline", () => this.act("toggleFile"), "附文件路径");
    for (const [index, item] of draft.items.entries())
      add(item.name, "close", () => this.act("remove", { index }), "移除");
    if (editor.selection) add("添加选区", "selection", () => this.act("selection"), editor.selection);
    add("添加文件或图片…", "attach", () => this.act("attachment"));
    add("添加技能…", "sparkle", () => this.act("skill"));
    add("后端", "server", () => this.act("backend"), draft.ai?.profile ?? "自动选择");
    add("模型", "symbol-method", () => this.act("model"), draft.ai?.model ?? "自动选择");
    return rows;
  }
}
