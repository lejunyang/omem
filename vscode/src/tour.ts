import { setTimeout as pause } from "node:timers/promises";
import * as vscode from "vscode";
import { followEvents, type Api } from "./api";
import type { Current } from "./current";
import { sectionOf } from "./design";
import { patchFiles, type Tasks } from "./tasks";
import { backgroundText, explain, newLine, rangeName, roundText, shortName, SKIM, trialText, type Change, type Note, type Notes, type Piece, type Range, type Segment, type Step, type TourView } from "./tour-data";

/**
 * The code tour of the current work in the editor (docs/v2/adapters/ide.md): the 导读 view lists its steps and
 * the pieces of code under each, a piece opens in the diff with what it does and why in a comment thread on
 * its first line, and there the reader asks, marks it as understood and notes what to change. All of it is
 * kept by omem, so this window and the web page show the same place and the same marks. The background and
 * the last page, where the notes go out, are read on the web page.
 */
type Node =
  | { kind: "state"; text: string; icon: string; tip?: string; write?: boolean }
  | { kind: "background" } | { kind: "end" } | { kind: "skim" }
  | { kind: "step"; step: Step; no: number }
  | { kind: "piece"; piece: Piece; seg: Segment }
  | { kind: "range"; range: Range; why: string; missed: boolean }
  | { kind: "note"; note: Note };
export class TourItem extends vscode.TreeItem {
  constructor(readonly node: Node) {
    super("", vscode.TreeItemCollapsibleState.None);
  }
}
/** A comment of a piece's thread that can be acted on: an answer, or something noted. */
class Said implements vscode.Comment {
  mode = vscode.CommentMode.Preview;
  author: vscode.CommentAuthorInformation;
  constructor(readonly body: vscode.MarkdownString, who: string, readonly label?: string, readonly contextValue?: string, readonly id?: string) {
    this.author = { name: who };
  }
}
const md = (text: string) => new vscode.MarkdownString(text);
type Event = { type: string; entity?: string; id?: string; runId?: string; status?: string; conversationId?: string };

export class Tours implements vscode.TreeDataProvider<TourItem> {
  data: TourView | null = null;
  /** The piece last opened here. */
  at: string | null = null;
  readonly threads = new Map<string, vscode.CommentThread>();
  private readonly controller = vscode.comments.createCommentController("omem-tour", "omem 导读");
  private readonly mark = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: new vscode.ThemeColor("editor.rangeHighlightBackground"), overviewRulerColor: new vscode.ThemeColor("editorInfo.foreground"), overviewRulerLane: vscode.OverviewRulerLane.Left });
  private readonly view: vscode.TreeView<TourItem>;
  private readonly subscriptions: vscode.Disposable[];
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly sides = new Map<string, { left: vscode.Uri; right: vscode.Uri; section: string }>();
  private step: string | null = null;
  private root: string | null = null;
  private loads = 0;
  private takes = 0;
  private latest: Promise<void> = Promise.resolve();
  private feed?: AbortController;

  constructor(private readonly api: Api, private readonly current: Current, private readonly tasks: Tasks) {
    this.controller.options = { placeHolder: "就这段代码追问，或写下要改什么、要问作者什么", prompt: "追问或记一条" };
    this.view = vscode.window.createTreeView("omem.tour", { treeDataProvider: this, manageCheckboxStateManually: true });
    this.subscriptions = [
      this.controller, this.mark, this.view,
      this.view.onDidChangeCheckboxState(({ items }) => { for (const [x, state] of items) if (x.node.kind === "piece") void this.read(x, state === vscode.TreeItemCheckboxState.Checked).catch(this.failed); }),
      vscode.window.onDidChangeVisibleTextEditors(() => this.highlight()),
      current.onDidChange(() => void this.load().catch(() => {})),
    ];
  }

  dispose() {
    this.feed?.abort();
    for (const s of this.subscriptions) s.dispose();
  }
  private readonly failed = (e: unknown) => { void vscode.window.showErrorMessage(`omem：${(e as Error).message}`); this.changed.fire(); };

  // ---- what omem holds ------------------------------------------------------------------------------

  load() {
    const loaded = this.reload();
    this.latest = loaded.then(() => {});
    return loaded;
  }
  private async reload() {
    const run = this.current.run, load = ++this.loads, take = ++this.takes, root = run?.rounds[0] ?? null;
    if (root !== this.root) {
      this.root = root;
      this.data = null;
      this.clear();
    }
    // An omem from before tours has no such address: no view.
    const data = run ? await this.api.get<TourView>(`/api/runs/${run.id}/tour`).catch(() => null) : null;
    if (load !== this.loads) return null;
    const was = this.data, same = !!was?.tour && was.tour.runId === data?.tour?.runId && was.tour.at === data.tour.at;
    if (was?.tour && (!same || was.stale !== data!.stale)) this.clear();
    // Marked or noted while this was on its way: that is the newer list.
    this.data = data && same && take !== this.takes ? { ...data, notes: was.notes } : data;
    const shown = !!data && (!!data.tour || data.mode !== "off");
    await vscode.commands.executeCommand("setContext", "omem.hasTour", shown);
    if (!shown) this.stop();
    else if (!this.feed) void this.listen();
    this.show();
    return data;
  }

  private stop() {
    this.feed?.abort();
    this.feed = undefined;
  }
  /** Follows the page and other windows; without an event stream it asks again now and then. */
  private async listen() {
    const feed = (this.feed = new AbortController());
    let wait = 2000;
    while (!feed.signal.aborted) {
      const began = Date.now();
      await followEvents<Event>(this.api, "/api/events", feed.signal, (e) => this.heard(e)).catch(() => {});
      if (Date.now() - began > 30_000) wait = 2000;
      await pause(this.waiting ? Math.min(wait, 4000) : wait, undefined, { signal: feed.signal }).catch(() => {});
      wait = Math.min(wait * 2, 60_000);
      if (!feed.signal.aborted) await this.load().catch(() => {});
    }
  }
  private heard(e: Event) {
    if (e.type === "changed" && e.id === this.root) {
      if (e.entity === "code-task") void this.load().catch(() => {});
      else if (e.entity === "code-tour") void this.again();
    } else if (e.type === "run" && e.runId === this.data?.running?.id) {
      if (e.status === "failed") void vscode.window.showWarningMessage("代码导读没有写完，可以再生成一次");
      void this.load().catch(() => {});
    }
    else if (this.waiting && ((e.type === "run" && ["done", "failed", "cancelled"].includes(e.status ?? "")) || (e.type === "conversation" && e.conversationId === this.data?.notes?.conversationId))) void this.again();
  }
  private get waiting() {
    return !!this.data?.running || !!this.data?.notes?.questions.some((q) => q.answer.state === "waiting") || !!this.data?.notes?.trials?.some((t) => t.state === "waiting");
  }
  private again() {
    return this.data?.tour ? this.take(this.api.get<Notes>(`/api/runs/${this.root}/tour/notes`)).catch(() => {}) : undefined;
  }
  /** The newest answer wins: a change made here is not undone by a list asked for before it. Done once what was changed shows. */
  private async take(request: Promise<Notes>): Promise<void> {
    const take = ++this.takes;
    const taken = (this.latest = request.then((notes) => {
      if (take !== this.takes || !this.data?.tour) return;
      this.data = { ...this.data, notes };
      this.show();
    }));
    await taken;
    if (take !== this.takes && this.latest !== taken) await this.latest.catch(() => {});
  }
  change(c: Change) {
    return this.take(this.api.post<Notes>(`/api/runs/${this.root}/tour/notes`, c));
  }
  private show() {
    for (const key of this.threads.keys()) this.render(key);
    this.changed.fire();
  }

  // ---- reading --------------------------------------------------------------------------------------

  private get multi() {
    return new Set(this.data?.patches.map((p) => p.space)).size > 1;
  }
  private find(key: string | null | undefined) {
    const piece = this.data?.notes?.pieces.find((p) => p.key === key), no = this.data?.tour?.steps.findIndex((s) => s.id === piece?.step) ?? -1;
    const step = this.data?.tour?.steps[no], seg = piece && step?.segments[piece.index];
    return piece && step && seg ? { piece, step, seg, no: no + 1 } : null;
  }
  /** A piece by its key, a row of the view, or the thread on its code. */
  keyOf(arg: unknown): string | null {
    if (typeof arg === "string") return arg;
    if (arg instanceof TourItem) return arg.node.kind === "piece" ? arg.node.piece.key : arg.node.kind === "note" ? arg.node.note.key : null;
    const thread = (arg as { thread?: vscode.CommentThread } | undefined)?.thread ?? arg;
    return [...this.threads].find(([, t]) => t === thread)?.[0] ?? null;
  }
  private uris(r: Range) {
    const id = `${r.space}:${r.file}`, known = this.sides.get(id), patch = this.data?.patches.find((p) => p.space === r.space);
    if (known || !patch || !this.root) return known;
    const section = sectionOf(patch.patch, r.file), file = section ? patchFiles(section)[0] : undefined;
    if (!file) return;
    // Once the code has gone on, the lines are only right in the code the tour was written for.
    const made = { ...this.tasks.sides(this.root, patch, file, !this.data!.stale), section };
    this.sides.set(id, made);
    return made;
  }

  /** Open a piece where it changed, with the explanations of its whole step on the code. */
  async open(key: string) {
    const found = this.find(key);
    if (!found) return void vscode.window.showInformationMessage("导读已经重写，这段代码不在里面了");
    const { step, seg, no } = found;
    this.at = key;
    if (this.step !== step.id || !this.threads.has(key)) this.place(step);
    await this.diff(seg, `第 ${no} 步 ${step.title}`);
    for (const [k, t] of this.threads) t.collapsibleState = k === key ? vscode.CommentThreadCollapsibleState.Expanded : vscode.CommentThreadCollapsibleState.Collapsed;
    this.highlight();
    if (this.data?.notes?.step !== step.id) await this.change({ do: "step", step: step.id });
    else this.changed.fire();
  }
  async diff(r: Range, title: string) {
    const at = this.uris(r);
    if (!at) return void vscode.window.showWarningMessage(`这份导读没有存下 ${r.file} 的改动`);
    const line = r.start ? (r.side ? newLine(at.section, r.start) : r.start) - 1 : 0;
    await vscode.commands.executeCommand("vscode.diff", at.left, at.right, `${r.file.split("/").pop()}（${title}）`, { selection: new vscode.Range(line, 0, line, 0) });
  }
  /** The next piece in reading order (or the one before), over the edges of steps. */
  async move(by: 1 | -1, arg?: unknown) {
    const pieces = this.data?.notes?.pieces ?? [], from = pieces.findIndex((p) => p.key === (this.keyOf(arg) ?? this.at));
    const to = from < 0 ? pieces.find((p) => p.step === this.data?.notes?.step) ?? pieces[0] : pieces[from + by];
    if (to) return this.open(to.key);
    if (by > 0 && pieces.length) await vscode.window.showInformationMessage("每一段都走过了", "去收尾").then((x) => (x ? vscode.commands.executeCommand("omem.tour.web", "end") : undefined));
  }
  async read(arg: unknown, on: boolean) {
    const key = this.keyOf(arg);
    if (key) await this.change({ do: "read", key, on });
  }

  // ---- the explanations on the code -------------------------------------------------------------------

  private clear() {
    for (const t of this.threads.values()) t.dispose();
    this.threads.clear();
    this.sides.clear();
    this.step = null;
    this.highlight();
  }
  private place(step: Step) {
    for (const t of this.threads.values()) t.dispose();
    this.threads.clear();
    this.step = step.id;
    for (const p of this.data?.notes?.pieces.filter((x) => x.step === step.id) ?? []) {
      const seg = step.segments[p.index], at = seg && this.uris(seg);
      if (!at) continue;
      // On its first line: under the last one, a long piece would have to be scrolled past before it is explained.
      const line = Math.max(0, (seg.start ?? 1) - 1);
      const thread = this.controller.createCommentThread(seg.side ? at.left : at.right, new vscode.Range(line, 0, line, 0), []);
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
      this.threads.set(p.key, thread);
      this.render(p.key);
    }
  }
  private render(key: string) {
    const thread = this.threads.get(key), found = this.find(key);
    if (!thread || !found) return;
    const { piece, step, seg, no } = found, notes = this.data!.notes!, author = this.data!.branchReview ? "作者" : "编码 Agent";
    thread.label = `第 ${no} 步 · ${piece.index + 1}/${step.segments.length} 段 · ${shortName(seg)}${piece.read ? " · 看懂了" : ""}`;
    thread.contextValue = piece.read ? "tour-read" : "tour";
    const asked = notes.questions.filter((q) => q.key === key), offers = (seg.ask ?? []).map((text, i) => ({ text, i })).filter((a) => !asked.some((q) => q.text === a.text));
    const ready = md(offers.map((a) => `[${a.text.replace(/[\\[\]`*_<>]/g, "\\$&")}](command:omem.tour.offer?${encodeURIComponent(JSON.stringify([key, a.i]))})`).join("\n\n"));
    // Only this command, which takes a place in the list and no words of the tour.
    ready.isTrusted = { enabledCommands: ["omem.tour.offer"] };
    thread.comments = [
      new Said(md(explain(seg)), "导读"),
      ...(offers.length ? [new Said(ready, "可能想问的", "点一个就问")] : []),
      ...asked.flatMap((q) => [
        new Said(md(q.text), "我"),
        new Said(md(q.answer.state === "waiting" ? "思考中…" : q.answer.text || "没有答上来，可以再问一次"), "omem", q.kept ? "留在讲解里" : undefined, q.answer.state === "answered" ? (q.kept ? "answer-kept" : "answer") : undefined, q.id),
      ]),
      ...(notes.trials ?? []).filter((t) => t.key === key).map((t) => new Said(md(trialText(t)), "omem", t.command)),
      ...notes.items.filter((x) => x.key === key).map((x) => new Said(md(x.text), "我", `${x.kind === "fix" ? "要改的" : `要问${author}的`}${x.sent ? "（已交出去）" : ""}`, x.sent ? undefined : "note", x.id)),
    ];
  }
  private highlight() {
    const found = this.find(this.at), at = found && this.threads.size ? this.uris(found.seg) : undefined, seg = found?.seg;
    const uri = at && (seg!.side ? at.left : at.right).toString();
    for (const e of vscode.window.visibleTextEditors)
      e.setDecorations(this.mark, uri === e.document.uri.toString() && seg!.start ? [new vscode.Range(seg!.start - 1, 0, (seg!.end ?? seg!.start) - 1, 0)] : []);
  }

  async ask(key: string | null, text: string) {
    if (!key || !text.trim()) return;
    await this.take(this.api.post<Notes>(`/api/runs/${this.root}/tour/questions`, { text: text.trim(), key }));
  }
  /** Try the code without this piece: omem does it in a copy of its own, and refuses with the reason where it cannot. */
  async tryWithout(arg: unknown) {
    const key = this.keyOf(arg);
    if (key) await this.take(this.api.post<Notes>(`/api/runs/${this.root}/tour/trials`, { key }));
  }
  offer(key: unknown, index: unknown) {
    const text = typeof key === "string" && typeof index === "number" ? this.find(key)?.seg.ask?.[index] : undefined;
    return text ? this.ask(key as string, text) : undefined;
  }
  async note(key: string | null, kind: Note["kind"], text: string) {
    if (key && text.trim()) await this.change({ do: "add", kind, text: text.trim(), key });
  }
  async remove(arg: unknown) {
    const id = arg instanceof Said ? arg.id : arg instanceof TourItem && arg.node.kind === "note" ? arg.node.note.id : null;
    if (id) await this.change({ do: "remove", id });
  }
  async keep(arg: unknown, on: boolean) {
    if (arg instanceof Said && arg.id) await this.change({ do: "keep", id: arg.id, on });
  }

  /** What was noted and not handed over yet, for the next round. Questions to a colleague are not the coding Agent's to answer. */
  due() {
    const items = this.data?.notes?.items.filter((x) => !x.sent && (x.kind === "fix" || !this.data!.branchReview)) ?? [];
    return { count: items.length, text: roundText(items, this.multi), sent: (run: string) => this.change({ do: "sent", ids: items.map((x) => x.id), run }) };
  }

  async write() {
    const d = this.data, run = this.current.run;
    if (!d || !run) return;
    if (d.running) return void vscode.window.showInformationMessage("正在写导读，写完会自动出现");
    if (d.why) return void vscode.window.showInformationMessage(d.why);
    const ok = await vscode.window.showInformationMessage(d.tour ? "按现在的代码重写导读？看懂的标记、问答和记下的都留着。" : "给这次改动写一份代码导读？", { modal: true, detail: `会用一次模型。${d.reviewing ? "评审还没结束，代码可能还会改。" : ""}` }, d.tour ? "重写" : "生成");
    if (!ok || run !== this.current.run) return;
    await this.api.post(`/api/runs/${run.id}/tour`, {});
    await this.load();
  }

  // ---- the 导读 view ----------------------------------------------------------------------------------

  getTreeItem(item: TourItem) {
    const n = item.node, notes = this.data?.notes, { Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
    const row = (label: string, description: string, icon: string) => { item.label = label; item.description = description; item.iconPath = new vscode.ThemeIcon(icon); };
    const web = (step: string) => { item.command = { command: "omem.tour.web", title: "在网页中看", arguments: [step] }; };
    if (n.kind === "state") {
      row(n.text, "", n.icon);
      item.tooltip = n.tip;
      if (n.write) item.command = { command: "omem.tour.write", title: "写导读" };
    } else if (n.kind === "background") {
      const read = notes?.pieces.filter((p) => p.read).length ?? 0;
      row("背景", `看懂 ${read} / ${notes?.pieces.length ?? 0} 段`, "book");
      item.tooltip = md(`${backgroundText(this.data!.tour!.background)}\n\n点开在网页上看`);
      web("bg");
    } else if (n.kind === "step") {
      const mine = notes?.pieces.filter((p) => p.step === n.step.id) ?? [], read = mine.filter((p) => p.read).length, here = notes?.step === n.step.id;
      row(`${n.no}. ${n.step.title}`, `${read}/${mine.length}${here ? " · 读到这里" : ""}`, read && read === mine.length ? "pass-filled" : here ? "arrow-right" : "circle-outline");
      // VS Code keeps what was folded by id: the step being read gets one of its own, so it opens up.
      item.id = `${n.step.id}${here ? ":here" : ""}`;
      item.collapsibleState = here ? Expanded : Collapsed;
      item.tooltip = md([n.step.about, n.step.tags.join(" · ")].filter(Boolean).join("\n\n") || n.step.title);
    } else if (n.kind === "piece") {
      item.label = shortName(n.seg);
      item.description = n.seg.what.replace(/\s+/g, " ").slice(0, 120);
      item.tooltip = md(`\`${rangeName(n.seg, this.multi)}\`\n\n${explain(n.seg)}`);
      item.checkboxState = { state: n.piece.read ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked, tooltip: n.piece.read ? "看懂了" : "看懂了就勾上" };
      item.contextValue = "tour-piece";
      if (n.piece.key === this.at) item.iconPath = new vscode.ThemeIcon("arrow-right");
      item.command = { command: "omem.tour.open", title: "看这段代码", arguments: [n.piece.key] };
    } else if (n.kind === "skim") {
      const { skim, missed } = this.data!.tour!;
      row("可以略读", `${skim.length} 处${missed.length ? ` · ${missed.length} 处没讲到` : ""}`, missed.length ? "warning" : "fold");
      item.collapsibleState = Collapsed;
    } else if (n.kind === "range") {
      row(shortName(n.range), n.why, n.missed ? "warning" : "file");
      item.tooltip = rangeName(n.range, this.multi);
      item.command = { command: "omem.tour.range", title: "看改动", arguments: [n.range] };
    } else if (n.kind === "end") {
      const due = notes?.items.filter((x) => !x.sent) ?? [], fix = due.filter((x) => x.kind === "fix").length;
      row("收尾", due.length ? `${fix} 条要改 · ${due.length - fix} 条要问` : "还没有记下什么", "checklist");
      item.tooltip = this.data!.branchReview ? "在网页上整理成评论草稿，由你复制去贴" : "在网页上交给下一轮；这里“修改单”的“开始修改”也会带上";
      if (due.length) item.collapsibleState = Collapsed;
      web("end");
    } else {
      row(n.note.text.replace(/\s+/g, " ").slice(0, 120), `${n.note.kind === "fix" ? "要改" : "要问"}${n.note.where ? ` · ${shortName(n.note.where)}` : ""}${n.note.where && !n.note.key ? " · 代码变了" : ""}`, n.note.kind === "fix" ? "edit" : "question");
      item.tooltip = n.note.text;
      item.contextValue = "tour-note";
      if (n.note.key) item.command = { command: "omem.tour.open", title: "看这段代码", arguments: [n.note.key] };
    }
    return item;
  }

  getChildren(parent?: TourItem): TourItem[] {
    const d = this.data;
    if (!d) return [];
    const of = (list: Node[]) => list.map((n) => new TourItem(n));
    if (!parent) {
      const state: Node[] = d.running ? [{ kind: "state", text: d.running.status === "queued" ? "导读在排队…" : "正在写导读…", icon: "sync~spin", tip: "写完会自动出现" }]
        : !d.tour ? [{ kind: "state", text: d.why ?? "生成导读", icon: d.why ? "info" : "sparkle", tip: "先讲这次改动要解决什么，再按步骤讲每段代码做什么、为什么这么写", write: !d.why }]
          : d.stale || d.tour.early ? [{ kind: "state", text: d.stale ? "代码又改了，按现在的重写" : "写的时候评审还没结束，可以重写", icon: "warning", tip: d.stale ? "下面讲的是写导读时的代码，打开看到的也是那时的版本" : undefined, write: true }] : [];
      return of([...state, ...(d.tour ? [{ kind: "background" } as const, ...d.tour.steps.map((step, i) => ({ kind: "step", step, no: i + 1 }) as const), ...(d.tour.skim.length || d.tour.missed.length ? [{ kind: "skim" } as const] : []), { kind: "end" } as const] : [])]);
    }
    const n = parent.node;
    if (n.kind === "step") return of((d.notes?.pieces ?? []).filter((p) => p.step === n.step.id && n.step.segments[p.index]).map((piece) => ({ kind: "piece", piece, seg: n.step.segments[piece.index] })));
    if (n.kind === "skim" && d.tour) return of([...d.tour.missed.map((range) => ({ kind: "range", range, why: "没讲到，要自己看", missed: true }) as const), ...d.tour.skim.map((range) => ({ kind: "range", range, why: [SKIM[range.reason], range.note].filter(Boolean).join("：") , missed: false }) as const)]);
    if (n.kind === "end") return of((d.notes?.items ?? []).filter((x) => !x.sent).map((note) => ({ kind: "note", note })));
    return [];
  }
}
