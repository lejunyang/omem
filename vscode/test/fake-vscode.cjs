// The parts of the `vscode` module the code tour uses, for tests without an editor (tour.test.cjs).
// Required first: everything loaded after it gets this as `vscode`.
const Module = require("node:module");

class EventEmitter {
  listeners = new Set();
  event = (fn) => (this.listeners.add(fn), { dispose: () => this.listeners.delete(fn) });
  fire(x) { for (const fn of [...this.listeners]) fn(x); }
}
class Uri {
  constructor(p) { Object.assign(this, { scheme: "", authority: "", path: "", query: "", fragment: "", ...p }); }
  static file(path) { return new Uri({ scheme: "file", path }); }
  static from(p) { return new Uri(p); }
  static parse(s) { const u = new URL(s); return new Uri({ scheme: u.protocol.slice(0, -1), authority: u.host, path: u.pathname, query: u.search.slice(1), fragment: u.hash.slice(1) }); }
  static joinPath(u, ...p) { return u.with({ path: [u.path.replace(/\/$/, ""), ...p].join("/") }); }
  with(p) { return new Uri({ ...this, ...p }); }
  get fsPath() { return this.path; }
  toString() { return `${this.scheme}://${this.authority}${this.path}${this.query ? `?${this.query}` : ""}${this.fragment ? `#${this.fragment}` : ""}`; }
}
class Position { constructor(line, character) { Object.assign(this, { line, character }); } }
class Range { constructor(a, b, c, d) { this.start = new Position(a, b); this.end = new Position(c, d); } }

const calls = [];
const editors = [];
const answers = [];
const changedEditors = new EventEmitter();
const handlers = {};
const disposable = (x = {}) => ({ dispose() { this.disposed = true; }, ...x });
const vscode = {
  // For the tests: what was asked of the editor, and what the person answers next.
  calls, editors, answers, handlers,
  EventEmitter, Uri, Position, Range,
  TreeItem: class { constructor(label, collapsibleState) { Object.assign(this, { label, collapsibleState }); } },
  ThemeIcon: class { constructor(id) { this.id = id; } },
  ThemeColor: class { constructor(id) { this.id = id; } },
  MarkdownString: class { constructor(value = "") { this.value = value; } appendMarkdown(v) { this.value += v; return this; } },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  CommentMode: { Editing: 0, Preview: 1 },
  CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
  OverviewRulerLane: { Left: 1 },
  ProgressLocation: { Notification: 15 },
  comments: { createCommentController: () => disposable({ createCommentThread: (uri, range, comments) => disposable({ uri, range, comments }) }) },
  commands: { async executeCommand(...args) { calls.push(args); return handlers[args[0]]?.(...args.slice(1)); } },
  window: {
    visibleTextEditors: editors,
    createTextEditorDecorationType: () => disposable(),
    createTreeView: () => { const boxes = new EventEmitter(); return disposable({ onDidChangeCheckboxState: boxes.event, boxes }); },
    onDidChangeVisibleTextEditors: changedEditors.event,
    ...Object.fromEntries(["showInformationMessage", "showWarningMessage", "showErrorMessage"].map((k) => [k, async (...args) => { calls.push([k, ...args]); return answers.shift(); }])),
  },
  workspace: { workspaceFolders: undefined, textDocuments: [], getConfiguration: () => ({ get: () => undefined, inspect: () => undefined }), fs: { stat: async () => ({}) } },
  env: {},
};
const load = Module._load;
Module._load = (id, ...rest) => (id === "vscode" ? vscode : load(id, ...rest));
module.exports = vscode;
