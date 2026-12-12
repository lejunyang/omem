import type { tweakChoices, tweakMatch, PanelTokens } from "../tweak-overlay.ts";
import type { stableClass, selectorFor, textStart, locate, lostPoint } from "./anchors.ts";

type PatchView = { selector: string; text?: string; scope: "one" | "all"; changes: { prop: string; from: string; to: string; token?: string; offScale?: boolean }[]; writeback?: { note: string } };
type View = {
  id: string; seq: number; version: number; scene: string | null; selector: string | null; anchor: { text?: string; rect?: { x: number; y: number; w: number; h: number }; viewport?: { w: number; h: number }; path?: string } | null;
  body: string; images: { url: string; title?: string }[]; author: { name: string }; source: string; status: "open" | "doing" | "done" | "dropped"; fixedIn: number | null; reply: string | null; mine: boolean; canManage: boolean;
  patch: PatchView | null;
};
type State = {
  proto: { id: string; title: string; version: number; status: string };
  version: number; scene: string | null; viewer: { kind: "user" | "guest"; name: string | null };
  versions: { seq: number; note: string; scenes: { name: string; title: string; href: string }[] }[];
  comments: View[];
  tokens: PanelTokens;
  tokensNote?: string;
};
type Helpers = {
  selectorFor: typeof selectorFor; locate: typeof locate; lostPoint: typeof lostPoint; textStart: typeof textStart; stableClass: typeof stableClass;
  tweakChoices: typeof tweakChoices; tweakMatch: typeof tweakMatch; props: [string, string][];
};

/** The overlay itself (runs in the page). `api`: where the host answers, `/pv/<id>/__omem/`. */
export function overlayMain(api: string, helpers: Helpers) {
  if (window.top !== window || document.querySelector("omem-comments")) return;
  const base = api.replace(/__omem\/$/, "");
  const NAME_KEY = "omem-comment-name";
  const host = document.createElement("omem-comments");
  host.setAttribute("style", "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483646;");
  const root = host.attachShadow({ mode: "open" });
  const css = `
:host{--bg:#f7f6f3;--panel:#fff;--sunken:#f0eee9;--line:#e4e1da;--ink:#1f2328;--ink2:#4b5059;--muted:#7a7f88;--accent:#2f5bd3;--accent-ink:#fff;--accent-soft:#e9effd;--ok:#2c7a4b;--ok-soft:#e6f3eb;--warn:#9a6200;--warn-soft:#fbf1dc;--danger:#b4322e;--danger-soft:#fbe9e8;--shadow:0 1px 2px rgba(20,20,20,.04),0 4px 16px rgba(20,20,20,.06);--shadow-lg:0 8px 40px rgba(20,20,20,.16);}
@media (prefers-color-scheme:dark){:host{--bg:#15171a;--panel:#1c1f23;--sunken:#121417;--line:#2b2f35;--ink:#e8e6e1;--ink2:#b9b6ae;--muted:#8b8f96;--accent:#7ea2ff;--accent-ink:#0f1320;--accent-soft:#1f2a44;--ok:#6cc391;--ok-soft:#18291f;--warn:#e2b45a;--warn-soft:#2d2412;--danger:#f08a85;--danger-soft:#331a19;}}
*{box-sizing:border-box;font-family:"Inter","PingFang SC","Hiragino Sans GB","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif;}
button{font:inherit;cursor:pointer;}
.fab{pointer-events:auto;position:fixed;right:16px;bottom:16px;display:flex;align-items:center;gap:6px;height:34px;padding:0 12px;border-radius:17px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font-size:13px;box-shadow:var(--shadow);white-space:nowrap;}
.fab b{display:inline-grid;place-items:center;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:var(--accent);color:var(--accent-ink);font-size:11px;font-weight:600;}
.fab:focus-visible,.btn:focus-visible,.chip:focus-visible,.item:focus-visible{outline:2px solid var(--accent);outline-offset:2px;}
.panel{pointer-events:auto;position:fixed;top:12px;right:12px;bottom:60px;width:340px;max-width:calc(100vw - 24px);display:flex;flex-direction:column;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:10px;box-shadow:var(--shadow-lg);font-size:13px;line-height:1.5;overflow:hidden;}
[hidden]{display:none!important;}
.head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--line);}
.title{flex:1;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.sec{padding:8px 12px;border-bottom:1px solid var(--line);display:flex;flex-direction:column;gap:6px;}
.label{color:var(--muted);font-size:12px;}
.chips{display:flex;flex-wrap:wrap;gap:4px;}
.chip{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--line);background:var(--panel);color:var(--ink2);font-size:12px;}
.chip[aria-pressed=true]{background:var(--accent-soft);border-color:var(--accent);color:var(--accent);}
.note{color:var(--muted);font-size:12px;}
.btn{height:28px;padding:0 10px;border-radius:6px;border:1px solid var(--line);background:var(--panel);color:var(--ink);font-size:12px;white-space:nowrap;flex:none;}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);}
.btn.ghost{border-color:transparent;background:transparent;color:var(--ink2);}
.btn:disabled{opacity:.5;cursor:default;}
.list{flex:1;overflow:auto;padding:4px 0;}
.empty{padding:16px 12px;color:var(--muted);}
.item{display:block;width:100%;text-align:left;padding:8px 12px;border:0;border-bottom:1px solid var(--line);background:none;color:var(--ink);}
.item:hover{background:var(--sunken);}
.row{display:flex;align-items:center;gap:6px;min-width:0;}
.who{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--ink2);font-size:12px;}
.num{flex:none;display:inline-grid;place-items:center;min-width:20px;height:20px;padding:0 5px;border-radius:10px;font-size:11px;font-weight:600;background:var(--accent);color:var(--accent-ink);}
.st{flex:none;font-size:11px;padding:0 6px;border-radius:4px;line-height:18px;}
.st.open{background:var(--warn-soft);color:var(--warn);} .st.doing{background:var(--accent-soft);color:var(--accent);} .st.done{background:var(--ok-soft);color:var(--ok);} .st.dropped{background:var(--sunken);color:var(--muted);}
.body{margin-top:4px;white-space:pre-wrap;overflow-wrap:anywhere;}
.reply{margin-top:4px;padding:4px 8px;border-left:2px solid var(--line);color:var(--ink2);white-space:pre-wrap;overflow-wrap:anywhere;}
.lost{margin-top:4px;color:var(--danger);font-size:12px;}
.acts{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;}
.imgs{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;} .imgs a{color:var(--accent);font-size:12px;}
.mark{pointer-events:auto;position:fixed;display:grid;place-items:center;min-width:22px;height:22px;padding:0 6px;border-radius:11px 11px 11px 3px;border:2px solid var(--panel);background:var(--accent);color:var(--accent-ink);font-size:11px;font-weight:700;box-shadow:var(--shadow);transform:translate(-4px,-18px);}
.mark.done,.mark.dropped{background:var(--muted);} .mark.lost{background:var(--danger);}
.mark.flash{outline:3px solid var(--accent-soft);}
.hl{position:fixed;border:2px solid var(--accent);background:rgba(47,91,211,.08);border-radius:3px;pointer-events:none;}
.hl span{position:absolute;left:-2px;top:-22px;max-width:320px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 6px;border-radius:4px;background:var(--accent);color:var(--accent-ink);font-size:11px;}
.pop{pointer-events:auto;position:fixed;width:300px;max-width:calc(100vw - 16px);display:flex;flex-direction:column;gap:8px;padding:10px;background:var(--panel);color:var(--ink);border:1px solid var(--line);border-radius:10px;box-shadow:var(--shadow-lg);font-size:13px;}
.pop .target{color:var(--muted);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
textarea,input{width:100%;font:inherit;font-size:13px;color:var(--ink);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:6px 8px;}
textarea{min-height:72px;resize:vertical;}
textarea:focus,input:focus{outline:2px solid var(--accent-soft);border-color:var(--accent);}
.end{display:flex;justify-content:flex-end;gap:6px;}
.err{color:var(--danger);font-size:12px;}
.bar{pointer-events:auto;position:fixed;left:50%;top:12px;transform:translateX(-50%);max-width:calc(100vw - 24px);display:flex;align-items:center;gap:8px;padding:6px 8px 6px 12px;border-radius:8px;background:var(--ink);color:var(--panel);font-size:12px;box-shadow:var(--shadow-lg);}
.bar span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.pop.tweak{width:340px;max-height:min(72vh,600px);}
.pop.tweak>*{flex:none;}
.pop.tweak>.tw-rows{flex:1 1 auto;min-height:0;}
.tw-rows{position:relative;overflow:auto;display:flex;flex-direction:column;gap:1px;}
.tw-row{display:flex;align-items:center;gap:6px;width:100%;min-height:28px;padding:2px 6px;border:0;border-radius:6px;background:none;color:var(--ink);font-size:12px;text-align:left;}
.tw-row:hover,.tw-row[aria-expanded=true]{background:var(--sunken);}
.tw-row:focus-visible{outline:2px solid var(--accent);outline-offset:-2px;}
.tw-row .k{flex:none;width:60px;color:var(--ink2);}
.tw-row .v{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-variant-numeric:tabular-nums;}
.tw-row .v b{color:var(--accent);font-weight:600;}
.tw-edit{display:flex;flex-direction:column;gap:6px;padding:6px;margin:0 0 4px;border:1px solid var(--line);border-radius:8px;}
.tw-edit .row input{flex:1;min-width:0;}
.sw{display:inline-block;flex:none;width:12px;height:12px;border-radius:3px;border:1px solid var(--line);vertical-align:-2px;margin-right:4px;}
.warn{color:var(--warn);font-size:12px;}
.patch{margin-top:4px;padding:4px 8px;border-radius:6px;background:var(--sunken);color:var(--ink2);font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere;}
@media (max-width:480px){.panel{top:auto;left:8px;right:8px;bottom:58px;width:auto;height:62vh;}.pop,.pop.tweak{left:8px!important;right:8px;bottom:58px;top:auto!important;width:auto;}.pop.tweak{max-height:70vh;}}
`;
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...kids: (Node | string | null | false)[]) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "text") e.textContent = v;
      else e.setAttribute(k, v);
    }
    for (const k of kids) if (k) e.append(k);
    return e;
  };
  const style = el("style", { text: css });
  const layer = el("div");
  const hl = el("div", { class: "hl", hidden: "" }, el("span"));
  const fab = el("button", { class: "fab", type: "button", "aria-label": "批注", title: "批注：看和提对这一页的修改意见" }, "批注");
  const fabCount = el("b", { text: "0" });
  fab.append(fabCount);
  const panel = el("aside", { class: "panel", hidden: "", "aria-label": "原型的批注" });
  const pop = el("div", { class: "pop", hidden: "", role: "dialog", "aria-label": "提一条批注" });
  const bar = el("div", { class: "bar", hidden: "" });
  // Colors compared as the page computes them (a token's hex and a computed rgb() are the same color).
  const normBox = el("span", { hidden: "" });
  root.append(style, layer, hl, panel, pop, bar, fab, normBox);
  document.documentElement.append(host);

  let state: State | null = null;
  let viewVersion: number | null = null;
  let picking = false;
  let hovered: Element | null = null;
  let error = "";
  let editing: string | null = null;
  const placed = new Map<string, { el: Element | null; mark: HTMLElement }>();
  // Inline styles the panel or a patch put on the page, to take them off again.
  type Restore = { el: HTMLElement; prop: string; value: string; priority: string };
  type Edit = { from: string; to: string; token?: string; offScale: boolean };
  type Tweak = { target: Element; unique: string; kind: string | null; count: number; scope: "one" | "all"; edits: Map<string, Edit>; restore: Restore[]; open: string | null; note: string };
  let tweak: Tweak | null = null;
  const applied = new Map<string, Restore[]>();
  const dismissed = new Set<string>();
  const norm = (v: string) => {
    normBox.style.color = "";
    normBox.style.color = v;
    return getComputedStyle(normBox).color || v;
  };
  const computed = (e: Element, prop: string) => getComputedStyle(e).getPropertyValue(prop).trim();
  function setInline(els: Element[], prop: string, value: string, into: Restore[]) {
    for (const x of els) {
      const h = x as HTMLElement;
      if (!h.style) continue;
      if (!into.some((r) => r.el === h && r.prop === prop)) into.push({ el: h, prop, value: h.style.getPropertyValue(prop), priority: h.style.getPropertyPriority(prop) });
      h.style.setProperty(prop, value, "important");
    }
  }
  function unsetInline(list: Restore[], prop?: string) {
    for (const r of [...list].reverse()) {
      if (prop && r.prop !== prop) continue;
      if (r.value) r.el.style.setProperty(r.prop, r.value, r.priority);
      else r.el.style.removeProperty(r.prop);
      list.splice(list.indexOf(r), 1);
    }
  }
  /** Where in the source the page says an element (or an ancestor) comes from: `file:line` (a column dropped). */
  const srcOf = (e: Element | null) => {
    for (let cur = e, i = 0; cur && i < 8; cur = cur.parentElement, i++) {
      for (const a of ["data-insp-path", "data-source", "data-loc"]) {
        const v = cur.getAttribute(a);
        if (v) return v.replace(/(:\d+):\d+$/, "$1").slice(0, 300);
      }
    }
    return undefined;
  };

  const at = () => {
    const p = location.pathname;
    const rest = p.startsWith(base) ? p.slice(base.length - 1) : p;
    return rest + location.search;
  };
  const call = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    const r = await fetch(api + path, {
      method: init.method ?? "GET", credentials: "same-origin",
      headers: { "x-omem-comments": "1", ...(init.body ? { "content-type": "application/json" } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((data && data.message) || `出错了（${r.status}）`);
    return data;
  };
  const load = async () => {
    try {
      state = (await call(`api/state?at=${encodeURIComponent(at())}${viewVersion ? `&version=${viewVersion}` : ""}`)) as State;
      error = "";
      dropStale();
      applyPending();
    } catch (e) {
      error = (e as Error).message;
    }
    render();
  };

  const textOf = (e: Element) => (e as HTMLElement).innerText || e.textContent || "";
  const find = (sel: string): Element[] => {
    try {
      return Array.from(document.querySelectorAll(sel)).filter((x) => !host.contains(x)).slice(0, 400);
    } catch {
      return [];
    }
  };
  const statusText = (c: View) => ({ open: "待改", doing: "在改", done: c.fixedIn ? `第 ${c.fixedIn} 版改好` : "改好了", dropped: "关掉了" })[c.status];
  const sceneHere = (c: View) => !state || !c.scene || !state.scene || c.scene === state.scene;
  const shown = () => (state ? state.comments.filter((c) => c.status !== "dropped" || c.mine) : []);

  function render() {
    const list = shown();
    fabCount.textContent = String(list.filter((c) => c.status === "open" || c.status === "doing").length);
    fab.setAttribute("aria-expanded", String(!panel.hidden));
    renderPanel(list);
    placeMarks();
  }

  function renderPanel(list: View[]) {
    panel.replaceChildren();
    const close = el("button", { class: "btn ghost", type: "button", "aria-label": "收起批注" }, "收起");
    close.onclick = () => toggle(false);
    panel.append(el("div", { class: "head" }, el("div", { class: "title", text: state ? `批注 · ${state.proto.title}` : "批注" }), close));
    if (!state) {
      panel.append(el("div", { class: "empty", text: error || "正在读批注…" }));
      return;
    }
    const s = state;
    const vSec = el("div", { class: "sec" }, el("div", { class: "label", text: "版本" }));
    const vChips = el("div", { class: "chips" });
    for (const v of s.versions.slice(-8)) {
      const b = el("button", { class: "chip", type: "button", "aria-pressed": String(v.seq === s.version), title: v.note || `第 ${v.seq} 版` }, `第 ${v.seq} 版`);
      b.onclick = () => {
        viewVersion = v.seq === s.proto.version ? null : v.seq;
        void load();
      };
      vChips.append(b);
    }
    if (!s.versions.length) vChips.append(el("span", { class: "note", text: "还没有交过版本" }));
    vSec.append(vChips);
    if (s.version !== s.proto.version) vSec.append(el("div", { class: "note", text: `页面上跑的是第 ${s.proto.version} 版的代码；这里列的是第 ${s.version} 版时的批注。` }));
    const scenes = s.versions.find((v) => v.seq === s.version)?.scenes ?? [];
    if (scenes.length) {
      const sc = el("div", { class: "chips" });
      for (const x of scenes) {
        const b = el("button", { class: "chip", type: "button", "aria-pressed": String(x.name === s.scene), title: x.name }, x.title);
        b.onclick = () => location.assign(x.href);
        sc.append(b);
      }
      vSec.append(el("div", { class: "label", text: "场景" }), sc);
    }
    panel.append(vSec);
    const tools = el("div", { class: "sec" });
    const pickBtn = el("button", { class: "btn primary", type: "button" }, picking ? "退出点选" : "在页面上点选元素提批注");
    pickBtn.onclick = () => setPicking(!picking);
    const plain = el("button", { class: "btn", type: "button" }, "不指元素，直接提");
    plain.onclick = () => openForm(null);
    tools.append(el("div", { class: "row" }, pickBtn, plain));
    if (error) tools.append(el("div", { class: "err", text: error }));
    panel.append(tools);
    const box = el("div", { class: "list" });
    const here = list.filter(sceneHere);
    const elsewhere = list.length - here.length;
    if (!here.length) box.append(el("div", { class: "empty", text: list.length ? "这个场景还没有批注。" : "还没有批注。点上面的按钮，在页面上点一个元素写下要改的地方。" }));
    for (const c of here) box.append(itemOf(c));
    if (elsewhere) box.append(el("div", { class: "empty", text: `其他场景还有 ${elsewhere} 条，切到那个场景能看到。` }));
    panel.append(box);
  }

  function itemOf(c: View) {
    const lost = c.selector && placed.get(c.id)?.el === null;
    const item = el("div", { class: "item", tabindex: "0", role: "button", "aria-label": `第 ${c.seq} 条批注` });
    item.append(el("div", { class: "row" }, el("span", { class: "num", text: String(c.seq) }), el("span", { class: "who", text: `${c.author.name}${c.source === "lark" ? " · 飞书" : c.source === "extension" ? " · 扩展" : c.source === "web" ? " · omem" : ""}` }), el("span", { class: `st ${c.status}`, text: statusText(c) })));
    if (editing === c.id) {
      const ta = el("textarea", { "aria-label": "改批注" }) as HTMLTextAreaElement;
      ta.value = c.body;
      const save = el("button", { class: "btn primary", type: "button" }, "保存");
      const cancel = el("button", { class: "btn", type: "button" }, "取消");
      save.onclick = (ev) => {
        ev.stopPropagation();
        void act(c, { body: ta.value });
      };
      cancel.onclick = (ev) => {
        ev.stopPropagation();
        editing = null;
        render();
      };
      ta.onclick = (ev) => ev.stopPropagation();
      item.append(ta, el("div", { class: "end" }, cancel, save));
      return item;
    }
    item.append(el("div", { class: "body", text: c.body }));
    if (c.images.length) {
      const imgs = el("div", { class: "imgs" });
      c.images.forEach((im, i) => imgs.append(el("a", { href: im.url, target: "_blank", rel: "noopener", text: im.title || `图片 ${i + 1}` })));
      item.append(imgs);
    }
    if (lost) item.append(el("div", { class: "lost", text: "元素找不到了：标记放在它原来的位置" }));
    if (!c.selector && c.source !== "preview" && c.source !== "extension") item.append(el("div", { class: "note", text: "没有定位" }));
    if (c.patch) {
      const lines = c.patch.changes.map((x) => `${(helpers.props.find((p) => p[0] === x.prop) ?? [x.prop, x.prop])[1]}：${x.from || "无"} → ${x.to}${x.token ? `（${x.token}）` : x.offScale ? "（不在档位里）" : ""}`);
      item.append(el("div", { class: "patch", text: `样式补丁${c.patch.scope === "all" ? "（这一类）" : ""}\n${lines.join("\n")}${c.patch.writeback ? `\n写不回：${c.patch.writeback.note}` : ""}` }));
    }
    if (c.reply) item.append(el("div", { class: "reply", text: `处理者：${c.reply}` }));
    const acts = el("div", { class: "acts" });
    const add = (label: string, fn: () => void) => {
      const b = el("button", { class: "btn", type: "button" }, label);
      b.onclick = (ev) => {
        ev.stopPropagation();
        fn();
      };
      acts.append(b);
    };
    if (c.mine && c.status !== "dropped") add("改", () => ((editing = c.id), render()));
    if (c.canManage && (c.status === "open" || c.status === "doing")) {
      add("标为改好", () => void act(c, { status: "done" }));
      add("关掉", () => void act(c, { status: "dropped" }));
    }
    if (c.canManage && (c.status === "done" || c.status === "dropped")) add("重新打开", () => void act(c, { status: "open" }));
    // A patch not written back: on the page again or off it, on the latest version's page only.
    if (c.patch && c.status !== "done" && c.status !== "dropped" && state && state.version === state.proto.version) {
      if (applied.has(c.id)) add("撤掉看原样", () => unapplyPatch(c));
      else add("再套上看看", () => applyPatch(c));
    }
    if (acts.childNodes.length) item.append(acts);
    item.onclick = () => focusComment(c);
    item.onkeydown = (ev) => {
      if (ev.key === "Enter" && ev.target === item) focusComment(c);
    };
    return item;
  }

  async function act(c: View, patch: { body?: string; status?: string }) {
    try {
      await call(`api/comments/${encodeURIComponent(c.id)}`, { method: "POST", body: patch });
      editing = null;
      await load();
    } catch (e) {
      error = (e as Error).message;
      render();
    }
  }

  function patchTargets(c: View): Element[] {
    const p = c.patch!;
    if (p.scope === "all") return find(p.selector);
    const one = helpers.locate({ selector: p.selector, text: p.text ?? c.anchor?.text }, find, textOf);
    return one ? [one] : [];
  }
  function putOn(c: View): boolean {
    const els = patchTargets(c);
    if (!els.length) return false;
    const list: Restore[] = [];
    for (const x of c.patch!.changes) setInline(els, x.prop, x.to, list);
    applied.set(c.id, list);
    return true;
  }
  function applyPatch(c: View) {
    if (!c.patch || applied.has(c.id)) return;
    if (!putOn(c)) error = `第 ${c.seq} 条补丁的元素找不到了`;
    else dismissed.delete(c.id);
    render();
  }
  function unapplyPatch(c: View) {
    unsetInline(applied.get(c.id) ?? []);
    applied.delete(c.id);
    dismissed.add(c.id);
    render();
  }
  /** This version's patches not yet written back go on the page again (an older version's only when asked). */
  function applyPending() {
    if (!state || state.version !== state.proto.version) return;
    const page = at().split("?")[0];
    for (const c of shown()) {
      if (!c.patch || c.patch.writeback || applied.has(c.id) || dismissed.has(c.id)) continue;
      if ((c.status !== "open" && c.status !== "doing") || c.version !== state.proto.version || !sceneHere(c)) continue;
      if (c.anchor?.path && c.anchor.path.split("?")[0] !== page) continue;
      putOn(c);
    }
  }
  /** Written back, closed, gone from the list: their inline styles come off. */
  function dropStale() {
    const live = new Map((state?.comments ?? []).map((c) => [c.id, c]));
    for (const [id, list] of applied) {
      const c = live.get(id);
      if (!c || c.status === "done" || c.status === "dropped") {
        unsetInline(list);
        applied.delete(id);
      }
    }
  }

  // ---- the style panel (“调样式”) ----
  function openTweak(target: Element) {
    const unique = helpers.selectorFor(target as never, (sel: string) => find(sel).length === 1);
    const classes = (typeof target.className === "string" ? target.className : "").split(/\s+/).filter((x) => x && helpers.stableClass(x)).slice(0, 2);
    const kind = classes.length ? `${target.tagName.toLowerCase()}${classes.map((x) => `.${x}`).join("")}` : null;
    const count = kind ? find(kind).length : 1;
    error = "";
    tweak = { target, unique, kind, count, scope: "one", edits: new Map(), restore: [], open: null, note: "" };
    renderTweak();
  }
  const tweakEls = () => (!tweak ? [] : tweak.scope === "all" && tweak.kind ? find(tweak.kind) : [tweak.target]);
  function setValue(prop: string, raw: string, token?: string) {
    if (!tweak) return;
    const value = raw.trim();
    if (!value) return undoProp(prop);
    if (/[;{}<>\\@]|url\s*\(/i.test(value)) {
      error = "只能填普通的样式值（不含分号、括号块和 url()）";
      return renderTweak();
    }
    const from = tweak.edits.get(prop)?.from ?? computed(tweak.target, prop);
    setInline(tweakEls(), prop, value, tweak.restore);
    const m = token ? { token, offScale: false } : helpers.tweakMatch(prop, value, state?.tokens ?? null, norm);
    tweak.edits.set(prop, { from, to: value, ...m });
    error = "";
    renderTweak();
  }
  function undoProp(prop: string) {
    if (!tweak) return;
    unsetInline(tweak.restore, prop);
    tweak.edits.delete(prop);
    renderTweak();
  }
  function setScope(scope: "one" | "all") {
    if (!tweak || tweak.scope === scope) return;
    unsetInline(tweak.restore);
    tweak.scope = scope;
    for (const [prop, e] of tweak.edits) setInline(tweakEls(), prop, e.to, tweak.restore);
    renderTweak();
  }
  function renderTweak() {
    if (!tweak) return;
    const t = tweak;
    const needName = state?.viewer.kind === "guest";
    pop.className = "pop tweak";
    const label = `${t.target.tagName.toLowerCase()}${helpers.textStart(textOf(t.target), 30) ? `：${helpers.textStart(textOf(t.target), 30)}` : ""}`;
    const parts: Node[] = [el("div", { class: "target", text: `调样式 · ${label}` })];
    if (t.kind && t.count > 1) {
      const seg = el("div", { class: "chips", role: "group", "aria-label": "改哪些元素" });
      for (const [k, text] of [["one", "只改这一个"], ["all", `改这一类（${t.count} 个）`]] as const) {
        const b = el("button", { class: "chip", type: "button", "aria-pressed": String(t.scope === k) }, text);
        b.onclick = () => setScope(k);
        seg.append(b);
      }
      parts.push(seg);
    }
    if (!state?.tokens) parts.push(el("div", { class: "note", text: state?.tokensNote ?? "没有设计规范：只能填任意值" }));
    const rows = el("div", { class: "tw-rows" });
    let focus: HTMLInputElement | null = null;
    let openBox: HTMLElement | null = null;
    for (const [prop, name] of helpers.props) {
      const edit = t.edits.get(prop);
      const cur = computed(t.target, prop);
      const row = el("button", { class: "tw-row", type: "button", "aria-expanded": String(t.open === prop) }, el("span", { class: "k", text: name }));
      const v = el("span", { class: "v" });
      if (edit) v.append(`${edit.from || "无"} → `, el("b", { text: edit.to }));
      else v.append(cur || "—");
      row.append(v);
      row.onclick = () => {
        t.open = t.open === prop ? null : prop;
        renderTweak();
      };
      rows.append(row);
      if (t.open !== prop) continue;
      const box = el("div", { class: "tw-edit" });
      const input = el("input", { "aria-label": `${name}的新值`, placeholder: "填任意值，或点下面的档位" }) as HTMLInputElement;
      input.value = edit?.to ?? cur;
      input.onkeydown = (ev) => {
        if (ev.key === "Enter") setValue(prop, input.value);
      };
      input.onchange = () => setValue(prop, input.value);
      focus = input;
      openBox = box;
      const line = el("div", { class: "row" }, input);
      if (edit) {
        const undo = el("button", { class: "btn", type: "button" }, "撤销");
        undo.onclick = () => undoProp(prop);
        line.append(undo);
      }
      box.append(line);
      const choices = helpers.tweakChoices(prop, state?.tokens ?? null, edit?.to ?? cur);
      if (choices.length) {
        const chips = el("div", { class: "chips" });
        for (const c of choices) {
          const b = el("button", { class: "chip", type: "button", title: c.token, "aria-pressed": String(edit?.token === c.token) });
          if (c.swatch) b.append(el("span", { class: "sw", style: `background:${c.swatch}` }));
          b.append(c.label);
          b.onclick = () => setValue(prop, c.value, c.token);
          chips.append(b);
        }
        box.append(chips);
      }
      if (edit?.offScale) box.append(el("div", { class: "warn", text: "不在档位里：确实要这个值就照存，补丁里会标出来" }));
      else if (edit?.token) box.append(el("div", { class: "note", text: `是 token ${edit.token}` }));
      rows.append(box);
    }
    parts.push(rows);
    const name = el("input", { placeholder: "你的名字（只问一次）", "aria-label": "你的名字" }) as HTMLInputElement;
    name.value = localStorage.getItem(NAME_KEY) ?? "";
    if (needName && !name.value) parts.push(name);
    const note = el("input", { placeholder: "补一句（可不写）", "aria-label": "补充说明" }) as HTMLInputElement;
    note.value = t.note;
    note.oninput = () => (t.note = note.value);
    parts.push(note);
    if (error) parts.push(el("div", { class: "err", text: error }));
    const reset = el("button", { class: "btn ghost", type: "button" }, "全部撤销") as HTMLButtonElement;
    reset.disabled = !t.edits.size;
    reset.onclick = () => {
      unsetInline(t.restore);
      t.edits.clear();
      renderTweak();
    };
    const cancel = el("button", { class: "btn", type: "button" }, "取消");
    cancel.onclick = closeForm;
    const save = el("button", { class: "btn primary", type: "button" }, `存成补丁${t.edits.size ? `（${t.edits.size}）` : ""}`) as HTMLButtonElement;
    save.disabled = !t.edits.size;
    save.onclick = async () => {
      if (needName && !name.value.trim()) {
        error = "先写上你的名字";
        return renderTweak();
      }
      if (needName) localStorage.setItem(NAME_KEY, name.value.trim());
      save.disabled = true;
      const r = t.target.getBoundingClientRect();
      const text = helpers.textStart(textOf(t.target), 60);
      const src = srcOf(t.target);
      const all = t.scope === "all" && !!t.kind;
      try {
        const made = (await call("api/comments", {
          method: "POST",
          body: {
            body: t.note.trim(), at: at(),
            ...(needName ? { name: name.value.trim() || localStorage.getItem(NAME_KEY) } : {}),
            selector: t.unique,
            anchor: { text, rect: { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height }, viewport: { w: innerWidth, h: innerHeight }, path: at() },
            patch: {
              selector: all ? t.kind : t.unique, tag: t.target.tagName.toLowerCase(), ...(text ? { text } : {}),
              scope: all ? "all" : "one", ...(all ? { count: t.count } : {}), ...(src ? { src } : {}),
              changes: [...t.edits].map(([prop, e]) => ({ prop, from: e.from, to: e.to, ...(e.token ? { token: e.token } : {}), ...(e.offScale ? { offScale: true } : {}) })),
            },
          },
        })) as View;
        // What is on the page now is that patch: it stays on, and comes off with it.
        applied.set(made.id, t.restore);
        tweak = null;
        closeForm();
        viewVersion = null;
        toggle(true);
        await load();
      } catch (e) {
        error = (e as Error).message;
        renderTweak();
      }
    };
    parts.push(el("div", { class: "end" }, reset, cancel, save));
    // The list keeps where it was scrolled, and the row being edited is shown whole.
    const scrolled = (pop.querySelector(".tw-rows") as HTMLElement | null)?.scrollTop ?? 0;
    pop.replaceChildren(...parts);
    pop.hidden = false;
    const r = t.target.getBoundingClientRect();
    pop.style.left = `${Math.max(8, Math.min(innerWidth - 352, r.right + 360 < innerWidth ? r.right + 8 : r.left - 352))}px`;
    pop.style.top = `${Math.max(8, Math.min(innerHeight - Math.min(innerHeight * 0.72, 600) - 8, r.top))}px`;
    rows.scrollTop = scrolled;
    if (openBox) {
      const b = openBox as HTMLElement;
      if (b.offsetTop + b.offsetHeight > rows.scrollTop + rows.clientHeight) rows.scrollTop = b.offsetTop + b.offsetHeight - rows.clientHeight;
      if (b.offsetTop - 30 < rows.scrollTop) rows.scrollTop = Math.max(0, b.offsetTop - 30);
    }
    if (focus) setTimeout(() => focus!.focus({ preventScroll: true }), 0);
  }

  function focusComment(c: View) {
    const p = placed.get(c.id);
    if (p?.el) (p.el as HTMLElement).scrollIntoView({ block: "center", behavior: "smooth" });
    else if (p) window.scrollTo({ top: Math.max(0, (c.anchor?.rect?.y ?? 0) - innerHeight / 3), behavior: "smooth" });
    if (p) {
      p.mark.classList.add("flash");
      setTimeout(() => p.mark.classList.remove("flash"), 1200);
    }
  }

  function placeMarks() {
    // Markers for this page only: the comment's recorded page (path without the query) is this one.
    const page = at().split("?")[0];
    const onPage = (c: View) => !c.anchor?.path || c.anchor.path.split("?")[0] === page;
    const want = state && state.version === state.proto.version ? shown().filter((c) => c.selector && sceneHere(c) && onPage(c) && c.status !== "dropped") : [];
    const keep = new Set(want.map((c) => c.id));
    for (const [id, p] of placed) if (!keep.has(id)) (p.mark.remove(), placed.delete(id));
    for (const c of want) {
      let p = placed.get(c.id);
      if (!p) {
        const mark = el("button", { class: "mark", type: "button", text: String(c.seq), title: `${c.author.name}：${c.body.slice(0, 80)}` });
        mark.onclick = () => {
          toggle(true);
          const item = panel.querySelector(`[aria-label="第 ${c.seq} 条批注"]`) as HTMLElement | null;
          item?.scrollIntoView({ block: "nearest" });
          item?.focus();
        };
        layer.append(mark);
        p = { el: null, mark };
        placed.set(c.id, p);
      }
      if (!p.el || !p.el.isConnected) p.el = helpers.locate({ selector: c.selector, text: c.anchor?.text }, find, textOf);
      p.mark.className = `mark ${c.status}${p.el ? "" : " lost"}`;
      if (p.el) {
        const r = p.el.getBoundingClientRect();
        const hidden = r.width === 0 && r.height === 0;
        p.mark.style.display = hidden ? "none" : "";
        p.mark.style.left = `${Math.min(innerWidth - 26, Math.max(4, r.right - 8))}px`;
        p.mark.style.top = `${Math.max(20, r.top)}px`;
      } else {
        const pt = helpers.lostPoint(c.anchor, document.documentElement.clientWidth);
        p.mark.style.display = pt ? "" : "none";
        if (pt) {
          p.mark.style.left = `${pt.x - scrollX}px`;
          p.mark.style.top = `${pt.y - scrollY}px`;
        }
        p.mark.title = `元素找不到了 · ${c.author.name}：${c.body.slice(0, 80)}`;
      }
    }
  }

  // ---- picking an element ----
  const ours = (ev: Event) => ev.composedPath().includes(host);
  const onMove = (ev: MouseEvent) => {
    if (!picking || ours(ev)) return;
    const t = ev.target as Element | null;
    if (!t || t === document.documentElement || t === document.body) return void (hl.hidden = true);
    hovered = t;
    const r = t.getBoundingClientRect();
    Object.assign(hl.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    (hl.firstChild as HTMLElement).textContent = `${t.tagName.toLowerCase()}${helpers.textStart(textOf(t), 24) ? ` · ${helpers.textStart(textOf(t), 24)}` : ""}`;
    hl.hidden = false;
  };
  const swallow = (ev: Event) => {
    if (!picking || ours(ev)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };
  const onClick = (ev: MouseEvent) => {
    if (!picking || ours(ev)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();
    const t = (ev.target as Element | null) ?? hovered;
    if (!t || t === document.documentElement || t === document.body) return;
    setPicking(false);
    openForm(t);
  };
  const onKey = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    if (!pop.hidden) closeForm();
    else if (picking) setPicking(false);
  };
  function setPicking(on: boolean) {
    picking = on;
    hl.hidden = true;
    bar.hidden = !on;
    if (on) {
      const stop = el("button", { class: "btn", type: "button" }, "退出");
      stop.onclick = () => setPicking(false);
      bar.replaceChildren(el("span", { text: "点一下要改的元素（Esc 退出）" }), stop);
    }
    render();
  }

  function openForm(target: Element | null) {
    const needName = state?.viewer.kind === "guest";
    const ta = el("textarea", { placeholder: "这里要改成什么样？", "aria-label": "批注内容" }) as HTMLTextAreaElement;
    const name = el("input", { placeholder: "你的名字（只问一次）", "aria-label": "你的名字" }) as HTMLInputElement;
    name.value = localStorage.getItem(NAME_KEY) ?? "";
    const err = el("div", { class: "err" });
    const send = el("button", { class: "btn primary", type: "button" }, "提交") as HTMLButtonElement;
    const cancel = el("button", { class: "btn", type: "button" }, "取消");
    cancel.onclick = closeForm;
    const tweakBtn = target ? el("button", { class: "btn ghost", type: "button", title: "直接改这个元素的间距、字号、颜色，改完存成样式补丁" }, "调样式") : null;
    if (tweakBtn && target) tweakBtn.onclick = () => openTweak(target);
    pop.className = "pop";
    const label = target ? `${target.tagName.toLowerCase()}${helpers.textStart(textOf(target), 30) ? `：${helpers.textStart(textOf(target), 30)}` : ""}` : "不指元素，整页的意见";
    pop.replaceChildren(el("div", { class: "target", text: label }), ...(needName && !name.value ? [name] : []), ta, err, el("div", { class: "end" }, ...(tweakBtn ? [tweakBtn] : []), cancel, send));
    send.onclick = async () => {
      if (!ta.value.trim()) return void (err.textContent = "写一句要改的地方");
      if (needName && !name.value.trim()) return void (err.textContent = "先写上你的名字");
      if (needName) localStorage.setItem(NAME_KEY, name.value.trim());
      send.disabled = true;
      try {
        const r = target?.getBoundingClientRect();
        await call("api/comments", {
          method: "POST",
          body: {
            body: ta.value.trim(),
            at: at(),
            ...(needName ? { name: name.value.trim() || localStorage.getItem(NAME_KEY) } : {}),
            ...(target && r ? {
              selector: helpers.selectorFor(target as never, (sel: string) => find(sel).length === 1),
              anchor: { text: helpers.textStart(textOf(target), 60), rect: { x: r.left + scrollX, y: r.top + scrollY, w: r.width, h: r.height }, viewport: { w: innerWidth, h: innerHeight }, path: at() },
            } : {}),
          },
        });
        closeForm();
        viewVersion = null;
        toggle(true);
        await load();
      } catch (e) {
        err.textContent = (e as Error).message;
        send.disabled = false;
      }
    };
    pop.hidden = false;
    const r = target?.getBoundingClientRect();
    const left = r ? Math.min(innerWidth - 312, Math.max(8, r.left)) : innerWidth / 2 - 150;
    const top = r ? (r.bottom + 230 < innerHeight ? r.bottom + 8 : Math.max(8, r.top - 230)) : innerHeight / 3;
    pop.style.left = `${Math.max(8, left)}px`;
    pop.style.top = `${top}px`;
    setTimeout(() => (needName && !name.value ? name : ta).focus(), 0);
  }
  function closeForm() {
    // Leaving the panel without keeping a patch takes its changes off the page.
    if (tweak) unsetInline(tweak.restore);
    tweak = null;
    pop.hidden = true;
    pop.className = "pop";
    pop.replaceChildren();
  }
  function toggle(open?: boolean) {
    panel.hidden = !(open ?? panel.hidden);
    if (!panel.hidden && !state) void load();
    render();
  }
  fab.onclick = () => toggle();

  window.addEventListener("mousemove", onMove, true);
  for (const t of ["mousedown", "mouseup", "pointerdown", "pointerup", "touchstart"]) window.addEventListener(t, swallow, { capture: true, passive: false });
  window.addEventListener("click", onClick, true);
  window.addEventListener("keydown", onKey, true);

  // Markers follow the page: scrolling, resizing, the page changing, and its route (a single-page app).
  let frame = 0;
  const replace = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      placeMarks();
    });
  };
  window.addEventListener("scroll", replace, { capture: true, passive: true });
  window.addEventListener("resize", replace);
  new MutationObserver((records) => {
    if (records.every((r) => host.contains(r.target as Node) || r.target === host)) return;
    for (const p of placed.values()) if (p.el && !p.el.isConnected) p.el = null;
    replace();
  }).observe(document.body ?? document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
  let lastAt = at();
  const routed = () => {
    const now = at();
    if (now === lastAt) return;
    lastAt = now;
    for (const p of placed.values()) p.el = null;
    for (const list of applied.values()) unsetInline(list);
    applied.clear();
    void load();
  };
  for (const m of ["pushState", "replaceState"] as const) {
    const orig = history[m];
    history[m] = function (this: History, ...args: Parameters<History["pushState"]>) {
      const r = orig.apply(this, args);
      setTimeout(routed, 0);
      return r;
    } as History["pushState"];
  }
  window.addEventListener("popstate", routed);
  window.addEventListener("hashchange", routed);
  void load();
}
