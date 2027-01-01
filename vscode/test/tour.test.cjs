const { test } = require("node:test");
const assert = require("node:assert/strict");
const vscode = require("./fake-vscode.cjs");
const { Tours } = require("../out/tour.js");
const { Tasks } = require("../out/tasks.js");
const { Links } = require("../out/links.js");
const { newLine } = require("../out/tour-data.js");

const patch = [
  "diff --git a/refund.ts b/refund.ts", "--- a/refund.ts", "+++ b/refund.ts",
  "@@ -1,4 +1,4 @@", " export function refund(amount: number) {", "-  return amount;", "+  return Math.round(amount * 100) / 100;", " }", " ",
  "diff --git a/old.ts b/old.ts", "deleted file mode 100644", "--- a/old.ts", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-export const a = 1;", "-export const b = 2;", "",
].join("\n");
const A = "a".repeat(12), B = "b".repeat(12), C = "c".repeat(12);

/** An omem with one tour, answering as the routes do. */
function omem() {
  const seg = (file, start, end, what, more = {}) => ({ space: "shop", file, start, end, what, why: [], ...more });
  const view = {
    mode: "manual", why: null, running: null, reviewing: false, stale: false, branchReview: false,
    patches: [{ space: "shop", patch, from: "1".repeat(40), to: "2".repeat(40), at: "/work/shop" }],
    tour: {
      runId: "t1", at: "2027-01-01T00:00:00Z", early: false, skim: [{ space: "shop", file: "README.md", reason: "docs" }], missed: [],
      background: { problem: "退款金额会带很多位小数。", why: [], compare: [], watch: [], missing: [] },
      steps: [
        { id: "S1", title: "金额保留两位", tags: [], segments: [
          seg("refund.ts", 2, 2, "四舍五入到分", { why: [{ source: "record", text: "财务要求", quote: "# 保留两位小数", label: "需求" }, { source: "guess", text: "可能是为了对账" }], ask: ["负数怎么办？"] }),
          seg("old.ts", 1, 2, "旧的常量没人用了", { side: "old" }),
        ] },
        { id: "S2", title: "说明", tags: [], segments: [seg("refund.ts", 1, 1, "入口没变")] },
      ],
    },
    notes: { step: null, conversationId: "c1", pieces: [{ step: "S1", index: 0, key: A, read: false }, { step: "S1", index: 1, key: B, read: false }, { step: "S2", index: 0, key: C, read: false }], questions: [], items: [] },
  };
  const posts = [];
  let feed;
  const api = {
    reachable: true, view, posts, emit: (e) => feed.enqueue(Buffer.from(`data: ${JSON.stringify(e)}\n\n`)),
    conn: { uri: (p) => vscode.Uri.file(p), path: (u) => u.path },
    async get(path) {
      if (path.endsWith("/tour")) return structuredClone(view);
      if (path.endsWith("/tour/notes")) return structuredClone(view.notes);
      if (path.endsWith("/folders")) return { folders: [{ space: "shop", path: "/work/shop", kind: "work", branch: null }] };
      throw new Error(path);
    },
    async post(path, body) {
      posts.push([path, body]);
      const n = view.notes;
      if (body.do === "step") n.step = body.step;
      if (body.do === "read") n.pieces.find((p) => p.key === body.key).read = body.on;
      if (body.do === "add") n.items.push({ id: `i${n.items.length}`, kind: body.kind, text: body.text, key: body.key, where: { space: "shop", file: "refund.ts", start: 2, end: 2 }, sent: null });
      if (body.do === "remove") n.items = n.items.filter((x) => x.id !== body.id);
      if (body.do === "sent") for (const x of n.items) if (body.ids.includes(x.id)) x.sent = body.run;
      if (path.endsWith("/questions")) n.questions.push({ id: "q1", text: body.text, key: body.key, kept: false, conversationId: "c1", answer: { state: "waiting", text: "" } });
      if (path.endsWith("/trials")) n.trials = [{ id: "x1", key: body.key, command: "node --test", state: "waiting", text: "正在试", output: null, old: false }];
      return structuredClone(n);
    },
    async response(path, { signal }) {
      assert.equal(path, "/api/events");
      return new Response(new ReadableStream({ start(c) { feed = c; signal.addEventListener("abort", () => c.close()); } }), { headers: { "content-type": "text/event-stream" } });
    },
  };
  return api;
}
async function opened() {
  vscode.calls.length = 0;
  const api = omem(), moved = new vscode.EventEmitter();
  const current = { run: { id: "r2", rounds: ["r1", "r2"] }, folders: [{ space: "shop", path: "/work/shop" }], onDidChange: moved.event, async select() { throw new Error("这次交办不属于当前项目"); } };
  const tours = new Tours(api, current, new Tasks(api, current));
  await tours.load();
  return { api, current, tours, moved };
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const rows = (tours, parent) => tours.getChildren(parent).map((x) => tours.getTreeItem(x));
const said = (thread) => thread.comments.map((c) => c.body.value);

test("导读树：背景、每一步看懂了几段、可以略读、收尾，读到的那一步展开", async () => {
  const { api, tours } = await opened();
  assert.deepEqual(rows(tours).map((x) => [x.label, x.description]), [["背景", "看懂 0 / 3 段"], ["1. 金额保留两位", "0/2"], ["2. 说明", "0/1"], ["可以略读", "1 处"], ["收尾", "还没有记下什么"]]);
  const pieces = rows(tours, tours.getChildren()[1]);
  assert.deepEqual(pieces.map((x) => x.label), ["refund.ts:2", "old.ts:1–2（删掉的）"]);
  assert.equal(pieces[0].checkboxState.state, 0);
  api.view.notes.step = "S2";
  await tours.load();
  const now = rows(tours);
  assert.equal(now[2].collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
  assert.match(now[2].description, /读到这里/);
  tours.dispose();
});

test("打开一段：对比停在那一行，这一步每段的讲解挂在各自的代码上，原因带出处", async () => {
  const { api, tours } = await opened();
  await tours.open(A);
  const diff = vscode.calls.find((c) => c[0] === "vscode.diff");
  assert.equal(diff[1].scheme, "omem-rev");
  assert.equal(diff[2].toString(), "file:///work/shop/refund.ts", "右边是工作区里的文件");
  assert.equal(diff[4].selection.start.line, 1);
  assert.deepEqual([...tours.threads.keys()], [A, B], "只放这一步的");
  const [a, b] = tours.threads.values();
  assert.equal(a.collapsibleState, 1);
  assert.equal(b.collapsibleState, 0);
  assert.equal(b.uri.scheme, "omem-rev", "删掉的代码挂在改动前的那一边");
  assert.match(a.label, /第 1 步 · 1\/2 段 · refund\.ts:2/);
  const [words, offer] = said(a);
  assert.match(words, /四舍五入到分[^]*\*\*有记录\*\* 财务要求[^]*> \\# 保留两位小数[^]*出自 需求[^]*\*\*推测\*\*/);
  assert.match(offer, /^\[负数怎么办？\]\(command:omem\.tour\.offer\?/);
  assert.equal(a.comments[0].body.isTrusted, undefined, "讲解里的字不能触发命令");
  assert.deepEqual(a.comments[1].body.isTrusted, { enabledCommands: ["omem.tour.offer"] });
  assert.deepEqual(api.posts, [["/api/runs/r1/tour/notes", { do: "step", step: "S1" }]], "网页跟到这一步");
  await tours.move(1);
  assert.equal(tours.at, B);
  await tours.move(1);
  assert.deepEqual([...tours.threads.keys()], [C], "走到下一步，换成那一步的讲解");
  assert.ok(a.disposed);
  tours.dispose();
});

test("追问和记录存在 omem：回答好了自己出现，网页上勾的这里也勾上", async () => {
  const { api, tours } = await opened();
  await tours.open(A);
  const thread = tours.threads.get(A);
  await tours.offer(A, 0);
  await tours.offer(A, 7);
  assert.deepEqual(api.posts.filter(([p]) => p.endsWith("/questions")), [["/api/runs/r1/tour/questions", { text: "负数怎么办？", key: A }]]);
  assert.deepEqual(said(thread).slice(1), ["负数怎么办？", "思考中…"], "问过的不再列");
  api.view.notes.questions[0].answer = { state: "answered", text: "向正方向舍入。" };
  api.emit({ type: "conversation", conversationId: "c1" });
  await settle();
  assert.equal(said(thread).at(-1), "向正方向舍入。");
  assert.equal(thread.comments.at(-1).contextValue, "answer");

  await tours.note(tours.keyOf({ thread, text: "" }), "fix", "负数单独处理");
  await tours.note(A, "ask", "财务确认过吗？");
  assert.equal(thread.comments.at(-2).label, "要改的");
  const end = () => tours.getChildren().at(-1);
  assert.equal(tours.getTreeItem(end()).description, "1 条要改 · 1 条要问");

  api.view.notes.pieces[0].read = true;
  api.emit({ type: "changed", entity: "code-tour", id: "r1" });
  await settle();
  assert.equal(thread.contextValue, "tour-read");
  assert.equal(rows(tours, tours.getChildren()[1])[0].checkboxState.state, 1);

  const due = tours.due();
  assert.equal(due.count, 2);
  assert.equal(due.text.split("\n")[0], "读完代码导读后要改 1 处（负数单独处理）：", "和网页同一句（test/web/code-tour.test.ts）");
  assert.match(due.text, /\[1\] refund\.ts:2：负数单独处理[^]*不一定要改代码[^]*财务确认过吗？/);
  await due.sent("r3");
  assert.equal(tours.due().count, 0);
  api.view.branchReview = true;
  api.view.notes.items = [{ id: "x", kind: "ask", text: "问作者", key: A, where: null, sent: null }];
  await tours.load();
  assert.equal(tours.due().count, 0, "要问同事的不交给编码 Agent");
  tours.dispose();
});

test("试着去掉一段：结果是线程里的一条，输出里的字不会变成格式", async () => {
  const { api, tours } = await opened();
  await tours.open(A);
  const thread = tours.threads.get(A);
  await tours.tryWithout({ thread });
  assert.deepEqual(api.posts.at(-1), ["/api/runs/r1/tour/trials", { key: A }]);
  assert.equal(said(thread).at(-1), "正在试");
  Object.assign(api.view.notes.trials[0], { state: "fails", text: "不通过。", output: "```````\n[点我](command:x)" });
  api.emit({ type: "run", runId: "x1", status: "done" });
  await settle();
  assert.equal(said(thread).at(-1), "不通过。\n\n``````text\n`````\n[点我](command:x)\n``````");
  assert.equal(thread.comments.at(-1).body.isTrusted, undefined);
  tours.dispose();
});

test("代码又改了：打开的是写导读时的版本；换了交办就收起讲解", async () => {
  const { api, current, tours, moved } = await opened();
  await tours.open(A);
  api.view.stale = true;
  await tours.load();
  assert.equal(tours.threads.size, 0);
  assert.match(rows(tours)[0].label, /代码又改了/);
  vscode.calls.length = 0;
  await tours.open(A);
  const right = vscode.calls.find((c) => c[0] === "vscode.diff")[2];
  assert.equal(right.scheme, "omem-rev");
  assert.equal(new URLSearchParams(right.query).get("rev"), "2".repeat(40));
  const thread = tours.threads.get(A);
  current.run = null;
  moved.fire();
  await settle();
  assert.ok(thread.disposed);
  assert.deepEqual(tours.getChildren(), []);
  assert.deepEqual(vscode.calls.filter((c) => c[1] === "omem.hasTour").at(-1), ["setContext", "omem.hasTour", false]);
  tours.dispose();
});

test("从网页来的链接：认得出才打开；代码在别的项目时先问，开了工作区接着到那一段", async () => {
  const { api, current, tours } = await opened();
  const kept = new Map(), state = { get: (k) => kept.get(k), update: async (k, v) => void (v === undefined ? kept.delete(k) : kept.set(k, v)) };
  const links = new Links(api, current, tours, state, async () => {});
  const link = (q, path = "/tour") => links.handleUri(new vscode.Uri({ scheme: "vscode", authority: "omem.omem-vscode", path, query: q }));
  await link(`run=r1&key=${A}`);
  assert.equal(tours.at, A);
  for (const bad of [`run=r1&key=../x`, `run=../r&key=${A}`]) await link(bad);
  await link(`run=r1&key=${A}`, "/other");
  assert.equal(vscode.calls.filter((c) => /认不出来/.test(c[1])).length, 3);

  await link(`run=r9&key=${C}`);
  assert.equal(kept.size, 0, "没点打开就什么都不做");
  vscode.answers.push("打开工作区");
  await link(`run=r9&key=${C}`);
  assert.equal(vscode.calls.at(-1)[0], "vscode.openFolder");
  await links.resume();
  assert.equal(tours.at, A, "还没到那次交办的窗口里");
  current.run = { id: "r9", rounds: ["r9"] };
  await links.resume();
  assert.equal(tours.at, C);
  assert.equal(kept.size, 0);
  tours.dispose();
});

test("删掉的行在新文件里停在它原来的位置", () => {
  const section = ["@@ -3,4 +3,5 @@", " c", "-d", "+D", "+D2", " e", " f", "@@ -20,2 +21,1 @@", " t", "-u"].join("\n");
  assert.deepEqual([1, 4, 5, 10, 21].map((n) => newLine(section, n)), [1, 4, 6, 11, 22]);
});
