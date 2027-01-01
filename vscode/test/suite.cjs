// Runs inside VS Code's extension host (test/run.mjs): the seeded delegation's folder is open.
const assert = require("node:assert/strict");
const vscode = require("vscode");

const wait = async (what, check, ms = 60000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 300));
  }
};

exports.run = async function run() {
  const config = vscode.workspace.getConfiguration("omem");
  const G = vscode.ConfigurationTarget.Global;
  const port = Number(new URL(process.env.OMEM_TEST_URL).port);
  const ext = vscode.extensions.getExtension("omem.omem-vscode");
  const { api, status, current, chat, bench, runs, delegate, tasks, changed, design, tours, links } = await ext.activate();
  const step = (s) => console.log(`  · ${s}`);

  step("连接：这台机器上的 omem（只填端口）");
  await config.update("connection", "local", G);
  await config.update("port", port, G);
  assert.equal((await api.conn.target()).base, process.env.OMEM_TEST_URL);
  assert.equal(await status.check(), true);
  assert.match(status.item.text, /plug/);

  step("连接：直接连接，令牌不对时视图显示“连接 omem”");
  await config.update("connection", "direct", G);
  await config.update("url", process.env.OMEM_TEST_URL + "/", G);
  await api.conn.setToken("wrong");
  assert.equal(await status.check(), false);
  assert.match(status.item.text, /未连接/);
  assert.deepEqual(await runs.getChildren(), [], "没连上时列表为空，显示欢迎页的连接按钮");

  step("连接：粘贴 omem link 的链接，地址和令牌都填好");
  const { fromPasted } = require("../out/connection.js");
  const got = await fromPasted(`${process.env.OMEM_TEST_URL}/?token=${process.env.OMEM_TEST_TOKEN}`);
  assert.equal(got.url, process.env.OMEM_TEST_URL);
  await api.conn.setToken(got.token, got.url);
  assert.equal(await status.check(), true);
  await assert.rejects(fromPasted("随便写的"), /认不出来/);

  step("连接：旧配对仍能从数据目录读取，直接访问设备");
  await config.update("connection", "peer", G);
  await config.update("peer", "box", G);
  await config.update("home", process.env.OMEM_TEST_HOME, G);
  await config.update("port", 9, G);
  assert.deepEqual(await api.conn.target(), { base: process.env.OMEM_TEST_URL, token: process.env.OMEM_TEST_TOKEN });
  assert.equal(await status.check(), true);
  await config.update("peer", "nobody", G);
  await assert.rejects(api.conn.target(), /本机没有配对 nobody/);
  await config.update("peer", "box", G);
  await config.update("port", port, G);
  step("连接：加密配对经本机服务转发，插件不把配对标识发到设备的 HTTP 地址");
  {
    const fs = require("node:fs"), path = require("node:path");
    const home = fs.mkdtempSync(path.join(process.env.OMEM_TEST_HOME, "pinned-"));
    fs.mkdirSync(path.join(home, "secrets"));
    const peer = { id: "box", url: "http://127.0.0.1:9", token: "bound-selector", pin: "a".repeat(64) };
    fs.writeFileSync(path.join(home, "secrets", "peers.json"), JSON.stringify([peer]));
    try {
      await config.update("home", home, G);
      const target = await api.conn.target();
      assert.equal(target.base, process.env.OMEM_TEST_URL + "/api/peers/box");
      assert.equal(target.token, process.env.OMEM_TEST_TOKEN);
      assert.equal(await status.check(), true);
    } finally {
      await config.update("home", process.env.OMEM_TEST_HOME, G);
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
  assert.equal(api.conn.web("/runs/x"), null, "经转发时网页链接改成提示 omem peer open");
  // That machine's files are not this window's without an SSH host: no delegation here.
  await vscode.commands.executeCommand("omem.refresh");
  assert.equal(current.run, null);
  assert.deepEqual(await runs.getChildren(), [], "没认出仓库时不列全部交办");
  await config.update("sshHost", "box-host", G);
  assert.equal(api.conn.uri("/srv/work/a.ts").toString(), "vscode-remote://ssh-remote%2Bbox-host/srv/work/a.ts");
  assert.equal(api.conn.path(api.conn.uri("E:\\work\\a.ts")), "E:/work/a.ts");
  await config.update("sshHost", undefined, G);
  await config.update("home", undefined, G);
  await config.update("connection", "local", G);

  step("在 omem 的网页版 VS Code 里，固定连打开它的 omem，不看浏览器里存的设置");
  const hostedUrl = process.env.OMEM_TEST_URL;
  {
    process.env.OMEM_URL = hostedUrl;
    process.env.OMEM_TOKEN = process.env.OMEM_TEST_TOKEN;
    await config.update("connection", "peer", G);
    await config.update("peer", "elsewhere", G);
    try {
      assert.equal(api.conn.mode, "local");
      assert.equal(api.conn.server, hostedUrl);
      assert.equal(await api.conn.token(), process.env.OMEM_TEST_TOKEN);
      await api.get("/api/me");
    } finally {
      delete process.env.OMEM_URL;
      delete process.env.OMEM_TOKEN;
      await config.update("peer", undefined, G);
      await config.update("connection", "local", G);
    }
  }

  step("打开的文件夹认出是哪次交办");
  await vscode.commands.executeCommand("omem.refresh");
  assert.equal(current.run?.id, process.env.OMEM_TEST_RUN);
  assert.equal(current.folders.length, 1);

  step("交办按仓库隔离，外部交办和打开失败都不能覆盖当前评审");
  assert.equal(current.project.space.id, "shop-web");
  const items = await runs.getChildren();
  assert.equal(items.length, 3);
  assert.ok(items.every(item => item.work.spaceId === "shop-web"));
  assert.match(items.find(item => item.work.rootId === current.run.id).description, /当前/);
  const { enclosingSpace, belongs } = require("../out/project.js");
  const spaces = await api.get("/api/spaces");
  const repo = spaces.find(s => s.id === "shop-web");
  assert.equal(enclosingSpace(spaces, repo.rootPath + "/src").id, repo.id);
  assert.equal(enclosingSpace(spaces, repo.rootPath + "-other"), undefined);
  assert.equal(belongs({ spaceId: "other", repos: [{ space: repo.id }] }, repo.id), true);
  const initial = current.run, folders = current.folders;
  await assert.rejects(current.select(process.env.OMEM_TEST_OTHER_RUN), /不属于当前项目/);
  const originalGet = api.get;
  try {
    api.get = (path) => path.endsWith("/folders") ? Promise.reject(new Error("目录不可读")) : originalGet.call(api, path);
    await assert.rejects(current.select(process.env.OMEM_TEST_TASK_RUN), /目录不可读/);
  } finally {
    api.get = originalGet;
  }
  assert.equal(current.run, initial);
  assert.equal(current.folders, folders);

  step("评审问题挂在代码行上");
  await wait("评审问题", () => bench.findings.length === 2);
  let major = bench.findings.find((f) => f.finding.severity === "major");
  const minor = bench.findings.find((f) => f.finding.severity === "minor");
  assert.ok(major.thread, "有文件和行号的问题是评论线程");
  assert.match(major.thread.uri.fsPath, /refund\.ts$/);
  assert.equal(major.thread.range.start.line, 1);
  assert.equal(minor.thread, null, "没有文件的问题只在修改单里");
  assert.equal(major.thread.contextValue, "finding");

  step("在线程上标“改”，宿主记下决定");
  await vscode.commands.executeCommand("omem.finding.fix", major.thread);
  assert.equal(major.thread.contextValue, "finding-fix");
  const reviews = await api.get(`/api/runs/${current.run.id}/reviews`);
  assert.equal(reviews.reviews[0].findings.find((f) => f.id === major.finding.id).decision, "fix");

  step("选中代码提问，回答回到同一线程");
  const doc = await vscode.workspace.openTextDocument(major.thread.uri);
  const editor = await vscode.window.showTextDocument(doc);
  editor.selection = new vscode.Selection(1, 0, 1, 10);
  step("项目对话：引用代码、文件、图片和技能，指定模型，流式回答后接着聊");
  const { fileItem, readFileItem } = require("../out/chat-input.js");
  await vscode.commands.executeCommand("omem.addSelection");
  const session = await wait("项目对话", () => chat.session?.options && chat.session);
  assert.equal(session.project.space.id, "shop-web");
  assert.ok(session.options.backends.some(b => b.id === "fake"));
  assert.equal(session.draft.items[0]?.name, "refund.ts:2");
  assert.equal(session.draft.items[0]?.text, doc.getText(editor.selection));
  const image = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a9f80000000049454e44ae426082", "hex");
  session.add(fileItem("截图.png", image, "image/png"));
  session.add(await readFileItem(session.project, doc.uri));
  session.add({ kind: "skill", name: "review-demo", description: "检查金额取整" });
  session.draft.ai = { profile: "fake", model: "m2" };
  await session.send("这段代码怎么处理退款？");
  assert.equal(session.error, "");
  const request = session.live.id;
  assert.equal(session.draft.items.length, 0);
  const cid = session.id;
  await wait("项目回答", () => !session.live);
  assert.equal(session.error, "");
  const answer1 = session.messages.at(-1);
  assert.equal(answer1.role, "assistant");
  assert.match(answer1.text, /这段代码怎么处理退款/);
  assert.match(answer1.text, /"model":"m2"/);
  const detail = await api.get(`/api/conversations/${cid}`);
  assert.equal(detail.conversation.space_id, "shop-web");
  const sent = detail.messages[0];
  assert.equal(sent.runId, request);
  assert.match(sent.text, /review-demo/);
  assert.match(sent.meta.context, /仓库空间：商城前端（shop-web）/);
  assert.ok(sent.meta.context.includes(current.run.id));
  assert.ok(sent.meta.context.includes(doc.getText(editor.selection)));
  assert.deepEqual(sent.meta.attachments.map(a => [a.filename, a.label]), [["截图.png", "图片1"], ["refund.ts", "文件1"]]);
  assert.deepEqual((await api.get(`/api/runs/${request}`)).run.input.turnAi, { profile: "fake", model: "m2" });
  await session.send("继续上个问题");
  await wait("第二轮回答", () => !session.live);
  assert.equal(session.id, cid);
  assert.equal(session.messages.length, 4);
  assert.match(session.messages.at(-1).text, /继续上个问题/);

  step("新建、恢复、切到交办再回来，命令不排模型，失败保留草稿");
  await session.open();
  assert.equal(session.id, "");
  assert.equal(session.draft.ai, undefined);
  await session.list();
  assert.ok(session.history.some(c => c.id === cid));
  assert.ok(session.history.every(c => c.space_id === "shop-web"));
  session.draft.text = "还没有发送的草稿";
  step("简版侧栏沿用同一段对话和草稿，能往返交办并重试完整面板");
  await chat.simpleMode(true);
  const chatRows = chat.tree.getChildren();
  assert.ok(chatRows.some(row => row.label === "查看项目交办"));
  assert.ok(chatRows.some(row => row.label === "提问…" && row.description === session.draft.text));
  await vscode.commands.executeCommand("omem.showWork");
  await vscode.commands.executeCommand("omem.showChat");
  assert.equal(chat.session.draft.text, "还没有发送的草稿");
  await vscode.commands.executeCommand("omem.retryChat");
  assert.equal(chat.session, session);
  assert.equal(chat.session.draft.text, "还没有发送的草稿");
  await session.open(cid);
  assert.equal(session.messages.length, 4);
  assert.equal(session.draft.ai.model, "m2");
  await session.open();
  assert.equal(session.draft.text, "还没有发送的草稿");
  await session.send("/help");
  assert.equal(session.live, undefined);
  assert.match(session.messages.at(-1).text, /\/help/);
  await session.open();
  session.draft.ai = { profile: "no-such-backend" };
  session.add(fileItem("说明.txt", Buffer.from("说明")));
  await session.send("检查这份说明");
  assert.ok(session.error);
  assert.equal(session.draft.text, "检查这份说明");
  assert.equal(session.draft.items.length, 1);
  session.draft.ai = { profile: "fake" };
  await session.send("检查这份说明");
  assert.ok(session.live);
  const stopped = session.live.id;
  await session.stop();
  await wait("停止回答", () => !session.live);
  assert.equal((await api.get(`/api/runs/${stopped}`)).run.status, "cancelled");
  await session.open();
  step("切项目后不沿用上一项目的草稿、模型或对话");
  const root = current.project.folder;
  const other = spaces.find(s => s.id === "other");
  session.draft.text = "仅在本项目可见";
  await current.detect({ name: other.name, uri: vscode.Uri.file(other.rootPath), index: 1 });
  await chat.show();
  assert.equal(chat.session.project.space.id, "other");
  assert.equal(chat.session.draft.text, "");
  assert.equal(chat.session.draft.ai, undefined);
  assert.deepEqual((await runs.getChildren()).map(r => r.work.rootId), [process.env.OMEM_TEST_OTHER_RUN]);
  await chat.session.open(cid);
  assert.equal(chat.session.messages.length, 0);
  assert.match(chat.session.error, /不属于当前/);
  await current.detect(root);
  await chat.show();
  assert.equal(chat.session.draft.text, "仅在本项目可见");
  await wait("切回原项目后恢复评审", () => bench.findings.length === 2);
  major = bench.findings.find(f => f.finding.severity === "major");
  await vscode.commands.executeCommand("omem.showWork");
  await vscode.window.showTextDocument(doc);

  const asked = bench.startThread(editor);
  // Returns at once (VS Code clears the reply box then); the answer streams into the thread.
  bench.ask({ thread: asked, text: "这里为什么乘 100？" });
  assert.equal(asked.contextValue, "asked");
  const body = (c) => (typeof c.body === "string" ? c.body : c.body.value);
  await wait("回答", () => asked.comments.length === 2 && !/^(<details>[\s\S]*<\/details>\s*)?思考中…$/.test(body(asked.comments[1]).trim()));
  const answer = asked.comments[1];
  assert.equal(answer.author.name, "omem");
  const text = typeof answer.body === "string" ? answer.body : answer.body.value;
  assert.doesNotMatch(text, /没问成/);
  assert.match(text, /乘 100/, "假 Agent 回显问题");

  step("在评审问题的线程上写修改点：问题标为“改”，修改点带上问题编号");
  await vscode.commands.executeCommand("omem.finding.clear", major.thread);
  await bench.fixPoint({ thread: major.thread, text: "四舍五入改成向零取整" });
  assert.equal(major.thread.contextValue, "finding-fix");
  assert.equal(bench.fixPoints.length, 1);
  assert.match(bench.fixPoints[0].text, new RegExp(`#${major.finding.id}.*向零取整`));
  bench.deleteThread(major.thread);
  assert.equal(bench.fixPoints.length, 0);
  assert.ok(bench.findings.includes(major) && major.thread.comments.every((c) => c.label !== "修改点"), "删掉修改点，问题的线程还在");

  step("导读：从网页的链接打开一段，讲解挂在代码上；追问、看懂和记下的都存在 omem");
  const seen = await tours.load();
  assert.equal(tours.getTreeItem(tours.getChildren()[1]).label, "1. 金额四舍五入到分");
  const [changedLine, takenOut] = seen.notes.pieces;
  await links.handleUri(vscode.Uri.parse(`vscode://omem.omem-vscode/tour?run=${current.run.rounds[0]}&key=${changedLine.key}`));
  assert.equal(tours.at, changedLine.key);
  await wait("打开对比", () => vscode.window.activeTextEditor?.document.uri.scheme === "file");
  assert.equal(vscode.window.activeTextEditor.selection.start.line, 1);
  const told = tours.threads.get(changedLine.key);
  assert.match(told.comments[0].body.value, /先乘 100 取整[^]*有记录[^]*出自 任务/);
  assert.match((await vscode.workspace.openTextDocument(tours.threads.get(takenOut.key).uri)).getText(), /return amount;/, "删掉的那一行挂在改动前的版本上");
  await vscode.commands.executeCommand("omem.tour.offer", changedLine.key, 0);
  await wait("追问的回答", () => tours.data.notes.questions[0]?.answer.state === "answered");
  assert.match(told.comments.find((c) => c.contextValue === "answer").body.value, /负数怎么舍入/, "假 Agent 回显问题");
  await vscode.commands.executeCommand("omem.tour.read", told);
  assert.equal(told.contextValue, "tour-read");
  // As the web page would: this window follows.
  await api.post(`/api/runs/${current.run.id}/tour/notes`, { do: "read", key: takenOut.key, on: true });
  await wait("网页上勾的这里也勾上", () => tours.data.notes.pieces.every((p) => p.read));
  await vscode.commands.executeCommand("omem.tour.fix", { thread: told, text: "负数单独处理" });
  assert.equal(tours.due().count, 1);
  await vscode.window.showTextDocument(doc);

  step("记修改点，和标了“改”的问题一起开始修改");
  editor.selection = new vscode.Selection(0, 0, 0, 5);
  const point = bench.startThread(editor);
  bench.fixPoint({ thread: point, text: "函数名改成 roundRefund" });
  assert.equal(bench.fixPoints.length, 1);
  assert.equal(point.contextValue, "fixpoint");
  const next = await bench.startFix("顺便补一条测试");
  assert.ok(next?.id);
  const { run } = await api.get(`/api/runs/${next.id}`);
  // The delegation goes on by tasks from this fix on (review-fix.ts): the finding and the fix points are its tasks.
  const madeTasks = (await api.get(`/api/runs/${next.id}/tasks`)).tasks.map((t) => `${t.title}\n${t.doneWhen}`).join("\n");
  assert.match(madeTasks, /负数金额的舍入方向不对/);
  assert.match(madeTasks, /refund\.ts:1（工作区里的文件）：函数名改成 roundRefund/);
  assert.match(madeTasks, /顺便补一条测试/);
  assert.match(madeTasks, /负数单独处理/, "导读里记的一起交出去");
  assert.equal(tours.due().count, 0);
  assert.equal(bench.fixPoints.length, 0);
  await current.advance(run);
  assert.deepEqual(current.run.rounds, [process.env.OMEM_TEST_RUN, next.id]);
  await api.post(`/api/runs/${next.id}/cancel`);

  step("按修改项推进的交办：修改项视图、等你决定、看一项的改动（两边从 omem 读）、暂停和继续");
  await current.select(process.env.OMEM_TEST_TASK_RUN);
  const data = await tasks.load();
  assert.equal(data.taskMode, true);
  const top = tasks.getChildren();
  assert.equal(tasks.getTreeItem(top[0]).label, "等你决定 1 项");
  const groups = top.slice(1, -1).map((x) => tasks.getTreeItem(x).label);
  assert.deepEqual(groups, ["等你决定", "已完成"]);
  const doneItem = tasks.getChildren(top[2])[0];
  assert.equal(tasks.getTreeItem(doneItem).contextValue, "task-done-commits");
  assert.equal(tasks.getTreeItem(tasks.getChildren(top[1])[0]).contextValue, "task-owner");
  const opened = await tasks.showChanges("T1 的改动", "tasks=1");
  assert.equal(opened, 1, "多文件对比里一个文件");
  const { patches } = await api.get(`/api/runs/${process.env.OMEM_TEST_TASK_RUN}/task-diff?tasks=1`);
  const right = vscode.Uri.from({ scheme: "omem-rev", path: "/reason.ts", query: new URLSearchParams({ run: process.env.OMEM_TEST_TASK_RUN, space: "shop-web", rev: patches[0].to }).toString() });
  assert.match((await vscode.workspace.openTextDocument(right)).getText(), /requireReason/);
  const left = vscode.Uri.from({ scheme: "omem-rev", path: "/reason.ts", query: new URLSearchParams({ run: process.env.OMEM_TEST_TASK_RUN, space: "shop-web", rev: "" }).toString() });
  assert.equal((await vscode.workspace.openTextDocument(left)).getText(), "", "新增的文件左边是空的");

  step("和分支比较：右边是工作区里的文件，左边路径相同（不当成改名）；改动的文件按目录列出");
  assert.equal(await tasks.showChanges("和 main 比较", "base=main", true), 1);
  const [cmp] = changed.files;
  assert.equal(cmp.status, "A");
  assert.equal(cmp.right.scheme, "file", "右边是工作区里的文件，能提问、记修改点");
  assert.equal(cmp.left.scheme, "omem-rev");
  assert.equal(cmp.left.path, cmp.right.path, "VS Code 按两边路径判断改名");
  assert.equal(new URLSearchParams(cmp.left.query).get("file"), "reason.ts");
  const row = changed.getTreeItem(changed.getChildren()[0]);
  assert.equal(row.label, "reason.ts");
  assert.equal(row.description, "新增 +1 −0");
  assert.equal(row.command.command, "vscode.diff");
  // The tip checked out nowhere (a confirmed work's repository is back on main): both sides from omem.
  const taskFolder = current.folders.find((f) => f.space === "shop-web").path;
  // Electron may omit empty GIT_CONFIG_VALUE_n variables inherited from the test process.
  const checkout = (...args) => require("node:child_process").execFileSync("git", ["-C", taskFolder, "checkout", "-q", ...args], { env: { ...process.env, GIT_CONFIG_COUNT: "0" } });
  checkout("--detach", "HEAD~1");
  try {
    await tasks.showChanges("和 main 比较", "base=main", true);
    const [away] = changed.files;
    assert.equal(away.right.scheme, "omem-rev", "没有检出这个提交的目录时右边也从 omem 读");
    assert.match((await vscode.workspace.openTextDocument(away.right)).getText(), /requireReason/, "新增的文件能打开");
    assert.equal(away.left.path, away.right.path);
    // A fix point says which version its lines are of: the two sides' line numbers differ.
    for (const [uri, side] of [[away.right, `改动后的版本 ${new URLSearchParams(away.right.query).get("rev").slice(0, 8)}`], [away.left, "改动前的版本"]]) {
      const ed = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
      ed.selection = new vscode.Selection(0, 0, 0, 3);
      const t = bench.startThread(ed);
      await bench.fixPoint({ thread: t, text: "看一下" });
      assert.equal(bench.fixPoints.at(-1).file, `${current.folders.length > 1 ? "shop-web/" : ""}reason.ts:1（${side}）`);
      bench.deleteThread(t);
    }
  } finally {
    checkout("-");
  }
  await changed.clear();
  assert.equal(changed.files.length, 0);
  await tasks.pause(true);
  assert.equal(tasks.data.work.paused, "owner");
  await tasks.pause(false);
  assert.equal(tasks.data.work.paused, null);
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");

  step("方案视图：决定、意见和落在它下面的文件；点一个决定看它自己的改动");
  const dz = await design.load();
  assert.equal(dz.title, "退款原因必填的方案");
  const rows = design.getChildren();
  assert.equal(rows.length, 3, "方案一行，两个决定");
  assert.equal(design.getTreeItem(rows[0]).contextValue, "design");
  const d1 = design.getTreeItem(rows[1]);
  assert.equal(d1.label, "D1 提交退款时校验原因");
  assert.equal(d1.description, "新增 · 1 个文件 +1 −0 · 意见 1");
  assert.equal(d1.contextValue, "decision-files");
  assert.match(d1.tooltip.value, /入口.*退款表单的提交按钮/);
  assert.match(d1.tooltip.value, /T1 退款原因必填/);
  const d2 = design.getTreeItem(rows[2]);
  assert.equal(d2.description, "修改 · 没有改动");
  assert.equal(d2.command, undefined, "没有改动的决定点不开");
  const kids = design.getChildren(rows[1]);
  assert.deepEqual(kids.map((k) => design.getTreeItem(k).label), ["风险：旧版客户端不带原因字段，上线顺序没写", "reason.ts"]);
  assert.equal(await design.showDecision("D1"), 1);
  assert.equal(changed.title, "D1 提交退款时校验原因");
  assert.equal(changed.files[0].path, "reason.ts");
  assert.equal(changed.files[0].status, "A");
  assert.match((await vscode.workspace.openTextDocument(changed.files[0].right)).getText(), /requireReason/, "两边从 omem 读");
  assert.equal(await design.showDecision("D1", kids[1].node.file), 1, "只看决定里的一个文件");
  assert.equal(changed.title, "reason.ts（D1 提交退款时校验原因）");
  await changed.clear();
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");

  step("外部 Agent 还没交结果的交办：没有修改项和方案，也能看全部改动（没提交的算在内）、和分支比较");
  const peerRun = process.env.OMEM_TEST_PEER_RUN;
  await current.select(peerRun);
  assert.equal((await tasks.load()).taskMode, false);
  assert.equal(await design.load(), null);
  assert.equal(await tasks.showChanges("全部改动", "work=1", true), 2);
  const byPath = Object.fromEntries(changed.files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(byPath).sort(), ["format.ts", "refund.ts"]);
  assert.equal(byPath["format.ts"].status, "A", "没提交的新文件也在");
  assert.equal(byPath["refund.ts"].status, "M");
  assert.equal(byPath["refund.ts"].right.scheme, "file", "工作区在这台机器上：右边是工作区里的文件");
  assert.match((await vscode.workspace.openTextDocument(byPath["refund.ts"].left)).getText(), /return amount;/, "左边是交办开始时的版本");
  // The work folder on a machine this window cannot open: the right side is read from omem too, as the workspace has it now.
  const { patches: live } = await api.get(`/api/runs/${peerRun}/task-diff?work=1`);
  assert.equal(live[0].to, "worktree");
  assert.equal(await tasks.showPatches("全部改动", peerRun, live.map((x) => ({ ...x, at: undefined })), true), 2);
  const remote = changed.files.find((f) => f.path === "format.ts");
  assert.equal(remote.right.scheme, "omem-rev");
  assert.equal(new URLSearchParams(remote.right.query).get("rev"), "worktree");
  assert.match((await vscode.workspace.openTextDocument(remote.right)).getText(), /thousands/);
  assert.equal(await tasks.showChanges("和 main 比较", "base=main", true), 1, "和分支比较只算提交了的");
  await assert.rejects(api.get(`/api/runs/${peerRun}/task-diff?tasks=1`), /不是按修改项推进的/);
  await changed.clear();
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");

  step("写任务文档交办");
  const task = await vscode.workspace.openTextDocument({ language: "markdown", content: "<!-- omem 交办 · 空间 shop-web（商城前端）。 -->\n\n退款单列表加一列退款原因\n" });
  await vscode.window.showTextDocument(task);
  const lenses = delegate.provideCodeLenses(task);
  assert.equal(lenses.length, 1);
  // The first delegation is still open on main; this one runs beside it.
  await api.post(`/api/runs/${process.env.OMEM_TEST_RUN}/discard`).catch(() => {});
  const made = await delegate.submit(task.uri);
  assert.equal(made.title, "退款单列表加一列退款原因");
  await api.post(`/api/runs/${made.id}/cancel`);
  step("通过");
};
