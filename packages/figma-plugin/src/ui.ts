/**
 * The plugin's window (an iframe: network, no layers). Pairing with a code from omem's account page;
 * once paired it says hello, long-polls omem for tasks and hands them to the main thread (code.ts),
 * shows what it is doing, lists changes to existing layers for the designer to confirm, and reconnects
 * by itself when the connection drops. Plain DOM, text set with textContent only.
 */
import { backoff, checkBase, OmemClient, OmemError } from "./client.ts";
import { STORE_KEYS, type ChangeItem, type FileContext, type Task, type TaskResult, type ToMain, type ToUi } from "./protocol.ts";

declare const __OMEM_URL__: string;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const send = (m: ToMain) => parent.postMessage({ pluginMessage: m }, "*");
const el = (tag: string, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const state = {
  client: null as OmemClient | null,
  context: null as FileContext | null,
  version: "",
  user: "",
  running: false,
  helloed: false,
  failures: 0,
  busy: new Map<string, Task>(),
  confirm: null as { taskId: string; title: string; items: ChangeItem[]; expiresAt: number } | null,
  log: [] as { title: string; ok: boolean; note: string; at: Date }[],
};

const session = crypto.randomUUID();

function show(view: "pair" | "main") {
  $("pair").hidden = view !== "pair";
  $("main").hidden = view !== "main";
}

function setStatus(text: string, tone: "idle" | "busy" | "warn" | "bad" = "idle") {
  const s = $("status");
  s.textContent = text;
  s.dataset.tone = tone;
}

function render() {
  const c = state.client;
  $("server").textContent = c ? new URL(c.base).host : "";
  $("who").textContent = state.user ? `以 ${state.user} 的身份` : "";
  $("file").textContent = state.context ? `「${state.context.fileName}」 · ${state.context.page.name}` : "";
  // The status line: what the plugin is doing now.
  if (state.confirm) setStatus("等你确认：下面列的改动要你点了才执行", "warn");
  else if (state.busy.size) setStatus(`正在做：${[...state.busy.values()].map((t) => t.title).join("、")}`, "busy");
  else if (state.running && state.helloed) setStatus("连着 omem，等任务", "idle");
  // The confirmation panel.
  const box = $("confirm");
  box.hidden = !state.confirm;
  if (state.confirm) {
    $("confirm-title").textContent = state.confirm.title;
    const list = $("confirm-list");
    list.replaceChildren(...state.confirm.items.map((it) => {
      const li = el("li", it.missing ? "missing" : "");
      li.append(el("strong", "", it.name), el("span", "muted", ` · ${it.page}`));
      li.append(el("div", "what", it.missing ? `找不到节点 ${it.node}，不会改` : it.what.join("；")));
      if (it.why) li.append(el("div", "muted", it.why));
      return li;
    }));
  }
  // Recent tasks.
  const log = $("log");
  log.replaceChildren(...state.log.slice(0, 8).map((x) => {
    const li = el("li", x.ok ? "ok" : "bad");
    li.append(el("span", "mark", x.ok ? "✓" : "✕"), el("span", "title", x.title), el("span", "time", x.at.toTimeString().slice(0, 5)));
    if (x.note) li.append(el("div", "note", x.note));
    return li;
  }));
  $("log-empty").hidden = state.log.length > 0;
}

/** A short line about a task's result, for the list. */
function summary(task: Task, r: TaskResult): string {
  if (!r.ok) return r.error ?? "没有成功";
  const x = r.result ?? {};
  if (task.kind === "draw") {
    if (x.executed === false) return x.declined ? "你选了不执行" : "没有确认，没执行";
    const failed = (x.failed as unknown[] | undefined)?.length ?? 0;
    return `画了 ${(x.created as unknown[]).length} 个${(x.changed as unknown[]).length ? `，改了 ${(x.changed as unknown[]).length} 个` : ""}${failed ? `，${failed} 处没画成` : ""}`;
  }
  if (task.kind === "annotate") return `标了 ${Number(x.annotated ?? 0) + Number(x.labeled ?? 0)} 个`;
  if (task.kind === "selection") return `读了 ${(x.nodes as unknown[]).length} 个图层`;
  return "";
}

async function report(task: Task, r: TaskResult) {
  state.busy.delete(task.taskId);
  state.log.unshift({ title: task.title, ok: r.ok && (r.result?.executed !== false), note: summary(task, r), at: new Date() });
  render();
  try { await state.client?.result(task.taskId, r); }
  catch (e) { if ((e as OmemError).status !== 409) state.log[0].note += `（结果没交回 omem：${(e as Error).message}）`; render(); }
}

let presenceTimer: ReturnType<typeof setTimeout> | undefined;
function presence() {
  clearTimeout(presenceTimer);
  presenceTimer = setTimeout(() => {
    if (state.client?.token && state.helloed && state.context) state.client.presence(state.context, !!state.confirm).catch(() => {});
  }, 400);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Say hello, then long-poll until unpaired or the plugin closes; reconnect with a growing wait. */
async function loop() {
  if (state.running) return;
  state.running = true;
  while (state.client?.token) {
    try {
      if (!state.helloed) {
        const r = await state.client.hello(state.context!, state.version);
        state.user = r.user;
        state.helloed = true;
        state.failures = 0;
        render();
      }
      const { tasks } = await state.client.poll();
      state.failures = 0;
      for (const t of tasks) {
        if (t.kind === "cancel") { send({ type: "cancel", taskId: t.taskId }); continue; }
        const task = t as Task;
        state.busy.set(task.taskId, task);
        send({ type: "run", task });
      }
      render();
    } catch (e) {
      const err = e as OmemError;
      if (err.status === 401) { await unpair(err.message); break; }
      state.helloed = false;
      if (err.status === 409) continue; // omem forgot this window (it restarted): hello again.
      state.failures++;
      const wait = backoff(state.failures);
      setStatus(`${err.message}；${Math.round(wait / 1000)} 秒后重连`, "bad");
      await sleep(wait);
    }
  }
  state.running = false;
}

async function unpair(why?: string) {
  if (state.client) state.client.token = null;
  state.helloed = false;
  state.user = "";
  send({ type: "store", key: STORE_KEYS.token, value: null });
  show("pair");
  $("pair-error").textContent = why ?? "";
}

async function pair() {
  const button = $<HTMLButtonElement>("pair-go");
  const error = $("pair-error");
  error.textContent = "";
  let base: string;
  try { base = checkBase($<HTMLInputElement>("pair-base").value); }
  catch (e) { error.textContent = (e as Error).message; return; }
  const code = $<HTMLInputElement>("pair-code").value.trim();
  if (!code) { error.textContent = "把 omem 账号页上的配对码粘进来"; return; }
  button.disabled = true;
  try {
    const client = new OmemClient(base, null, session);
    const r = await client.pair(code);
    state.client = client;
    state.user = r.user;
    send({ type: "store", key: STORE_KEYS.token, value: r.token });
    send({ type: "store", key: STORE_KEYS.base, value: base });
    $<HTMLInputElement>("pair-code").value = "";
    show("main");
    render();
    void loop();
  } catch (e) {
    error.textContent = (e as Error).message;
  } finally { button.disabled = false; }
}

window.onmessage = (event: MessageEvent) => {
  const m = (event.data as { pluginMessage?: ToUi }).pluginMessage;
  if (!m) return;
  if (m.type === "init") {
    state.context = m.context;
    state.version = m.version;
    const token = typeof m.stored[STORE_KEYS.token] === "string" ? (m.stored[STORE_KEYS.token] as string) : null;
    const base = typeof m.stored[STORE_KEYS.base] === "string" ? (m.stored[STORE_KEYS.base] as string) : __OMEM_URL__;
    $<HTMLInputElement>("pair-base").value = base;
    $("version").textContent = `插件 ${m.version}`;
    if (token) {
      try { state.client = new OmemClient(base, token, session); } catch { state.client = null; }
    }
    if (state.client?.token) { show("main"); setStatus("正在连接 omem…", "busy"); render(); void loop(); }
    else show("pair");
  } else if (m.type === "context") {
    state.context = m.context;
    render();
    presence();
  } else if (m.type === "done") {
    const task = state.busy.get(m.taskId);
    if (task) void report(task, m.result);
  } else if (m.type === "confirm") {
    state.confirm = { taskId: m.taskId, title: m.title, items: m.items, expiresAt: m.expiresAt };
    render();
    presence();
  } else if (m.type === "confirm-closed") {
    if (state.confirm?.taskId === m.taskId) state.confirm = null;
    render();
    presence();
  } else if (m.type === "cleared") {
    state.log.unshift({ title: "清掉标注", ok: true, note: `清掉 ${m.count} 处`, at: new Date() });
    render();
  }
};

$("pair-go").onclick = () => void pair();
$("pair-code").onkeydown = (e) => { if ((e as KeyboardEvent).key === "Enter") void pair(); };
$("disconnect").onclick = () => void unpair("已断开。要再连，在 omem 的账号页生成新的配对码。");
$("clear").onclick = () => send({ type: "clear-labels" });
$("confirm-yes").onclick = () => { if (state.confirm) send({ type: "confirm-answer", taskId: state.confirm.taskId, ok: true }); };
$("confirm-no").onclick = () => { if (state.confirm) send({ type: "confirm-answer", taskId: state.confirm.taskId, ok: false }); };
send({ type: "ready" });
