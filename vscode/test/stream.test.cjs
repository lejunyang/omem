const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ChatStream } = require("../out/chat-stream.js");

const stored = { type: "text", seq: 2, data: { text: "先读" } };

test("流按 UTF-8 解码，按运行隔离，补读同一事件不重复，结束时停止订阅", { timeout: 6000 }, async () => {
  const updates = Promise.withResolvers(), done = Promise.withResolvers();
  let writer, signal, finished = false;
  const feed = new ReadableStream({ start(controller) { writer = controller; } });
  const api = {
    async response(path, options) {
      assert.equal(path, "/api/events?run=run1");
      signal = options.signal;
      return new Response(feed, { headers: { "content-type": "text/event-stream" } });
    },
    async get(path) {
      if (!finished) return { run: { status: "running" }, events: [stored] };
      assert.equal(path, "/api/runs/run1?after=2");
      return { run: { status: "done" }, events: [stored, { type: "text", seq: 5, data: { text: "代码" } }] };
    },
  };
  const stream = new ChatStream(api, "run1", live => {
    if (live.text === "先读代码") updates.resolve(live);
  }, (_run, live) => done.resolve(live), done.reject);
  const push = event => {
    const data = Buffer.from("data: " + JSON.stringify(event) + "\r\n\r\n");
    // Split inside a Chinese character as a real HTTP response may do.
    const i = data.findIndex(b => b > 127) + 1;
    writer.enqueue(data.subarray(0, i));
    writer.enqueue(data.subarray(i));
  };
  stream.start();
  try {
    push({ type: "run-event", runId: "elsewhere", event: { type: "text-delta", data: { text: "其他项目" } } });
    push({ type: "run-event", runId: "run1", seq: 2, event: stored });
    for (const status of ["in_progress", "completed"]) {
      push({ type: "run-event", runId: "run1", seq: 3, event: { type: "tool", data: { id: "t1", title: "读文件", status } } });
    }
    push({ type: "run-event", runId: "run1", seq: -1, event: { type: "text-delta", data: { text: "代码" } } });
    assert.deepEqual((await updates.promise).tools, ["读文件"]);
    finished = true;
    push({ type: "run", runId: "run1", status: "done" });
    assert.equal((await done.promise).text, "先读代码");
    assert.ok(signal.aborted);
  } finally {
    writer.close();
    stream.dispose();
  }
});

test("没有实时流时可以补读，切换对话后忽略迟到的结果", async () => {
  const response = async () => new Response(null, { status: 404 });
  const get = async () => ({ run: { status: "done" }, events: [stored] });
  const seen = [];
  const done = (_run, live) => seen.push(live.text);
  const previous = new ChatStream({ response, get }, "a", assert.fail, done, assert.fail);
  previous.start();
  previous.dispose();
  const current = new ChatStream({ response, get }, "b", assert.fail, done, assert.fail);
  current.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, ["先读"]);
});
