// This page has no network access. Only the extension knows the server, credentials and file URIs.
(() => {
  const vscode = acquireVsCodeApi();
  const $ = selector => document.querySelector(selector);
  const input = $("textarea");
  const main = $("main");
  const submit = $("#submit");
  let state = { epoch: -1, items: [], history: [], editor: {}, offline: true };
  let reading = 0;
  let sticky = true;
  const send = (type, data = {}) => vscode.postMessage({ type, epoch: state.epoch, ...data });
  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  }
  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS(svg.namespaceURI, "use");
    svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", "#" + name);
    svg.append(use);
    return svg;
  }
  function button(title, click, glyph) {
    const node = el("button");
    node.title = title;
    node.setAttribute("aria-label", title);
    node.onclick = click;
    if (glyph) node.append(icon(glyph));
    return node;
  }
  const dialog = $("dialog");
  let objectUrl;
  $("dialog button").onclick = () => dialog.close();
  dialog.addEventListener("close", () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = undefined;
    $("dialog section").replaceChildren();
  });
  function preview(name, src, text) {
    $("dialog strong").textContent = name;
    const content = el(src ? "img" : "pre", text);
    if (src) { content.src = src; content.alt = name; }
    $("dialog section").replaceChildren(content);
    dialog.showModal();
  }
  function copy(text) {
    const b = button("复制", () => {
      send("copy", { text });
      b.replaceChildren(icon("check"));
      setTimeout(() => b.replaceChildren(icon("copy")), 1200);
    }, "copy");
    b.className = "copy";
    return b;
  }

  // A deliberately small Markdown subset. Never interpret a reply as HTML, a URL to fetch or a VS Code command.
  function inline(node, text) {
    let pos = 0;
    for (const m of text.matchAll(/`([^`\n]+)`|\*\*([^*\n]+)\*\*/g)) {
      node.append(text.slice(pos, m.index), el(m[1] ? "code" : "strong", m[1] || m[2]));
      pos = m.index + m[0].length;
    }
    node.append(text.slice(pos));
  }
  function answer(text) {
    const body = el("div", "", "answer");
    let code, language, list;
    function block() {
      const source = code.join("\n");
      const wrapper = el("div", "", "block");
      const title = el("div", language || "代码");
      title.append(copy(source));
      wrapper.append(title, el("pre", source));
      body.append(wrapper);
      code = undefined;
    }
    const lines = text.split(/\r?\n/);
    const cells = line => line.trim().replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());
    for (let n = 0; n < lines.length; n++) {
      const line = lines[n];
      if (/^\s*```/.test(line)) {
        list = undefined;
        if (code) block();
        else {
          code = [];
          language = line.trim().slice(3).trim();
        }
        continue;
      }
      if (code) { code.push(line); continue; }
      if (line.includes("|") && lines[n + 1]?.includes("|") && cells(lines[n + 1]).every(c => /^:?-{3,}:?$/.test(c))) {
        list = undefined;
        const table = el("table");
        const row = (line, kind) => {
          const tr = el("tr");
          for (const text of cells(line)) {
            const cell = el(kind);
            inline(cell, text);
            tr.append(cell);
          }
          table.append(tr);
        };
        row(line, "th");
        n++;
        while (lines[n + 1]?.includes("|")) row(lines[++n], "td");
        const wrap = el("div", "", "table");
        wrap.append(table);
        body.append(wrap);
        continue;
      }
      const item = /^\s*([-*+]|\d+[.)])\s+(.+)/.exec(line);
      if (item) {
        const kind = /^\d/.test(item[1]) ? "ol" : "ul";
        if (list?.localName !== kind) body.append(list = el(kind));
        const li = el("li");
        inline(li, item[2]);
        list.append(li);
        continue;
      }
      list = undefined;
      if (!line.trim()) continue;
      const prefix = /^(#{1,6}|>)\s+/.exec(line)?.[0];
      const node = el(!prefix ? "p" : prefix.startsWith(">") ? "blockquote" : "h3");
      inline(node, prefix ? line.slice(prefix.length) : line);
      body.append(node);
    }
    if (code) block();
    return body;
  }
  function fold(label, text) {
    const details = el("details");
    details.append(el("summary", label), el("pre", text));
    return details;
  }
  function article(m, live = false) {
    const node = el("article");
    if (m.role === "user") {
      node.className = "user";
      node.append(m.text);
      if (m.files?.length) {
        const files = el("div", "", "files");
        m.files.forEach((file, index) => {
          const label = `[${file.label}] ${file.filename}`;
          if (file.kind === "image" && /\.(png|jpe?g|gif|webp|bmp)$/.test(file.name)) {
            const show = button(label, () => send("image", { message: m.id, index }));
            show.append(el("span", label));
            files.append(show);
          } else files.append(el("div", label));
        });
        node.append(files);
      }
      if (m.context) node.append(fold("项目上下文", m.context));
    } else {
      const head = el("div", "", "author");
      head.append(icon("omem"), "omem");
      if (m.model) {
        const model = el("small", m.model);
        model.title = m.model;
        head.append(model);
      }
      if (m.text) head.append(copy(m.text));
      node.append(head);
      if (m.tools?.length) node.append(fold(`用了 ${m.tools.length} 次工具`, m.tools.join("\n")));
      if (m.text) node.append(answer(m.text));
      if (live) node.append(el("div", m.phase, "phase"));
    }
    return node;
  }
  function scroll() {
    if (sticky) main.scrollTop = main.scrollHeight;
    $("#bottom").hidden = sticky || main.scrollHeight <= main.clientHeight;
  }
  main.addEventListener("scroll", () => {
    sticky = main.scrollHeight - main.clientHeight - main.scrollTop < 42;
    $("#bottom").hidden = sticky;
  });
  $("#bottom").onclick = () => { sticky = true; scroll(); };
  new ResizeObserver(scroll).observe(main);

  function paintLive() {
    const open = $("#live details")?.open;
    $("#live").replaceChildren(...(state.live ? [article(state.live, true)] : []));
    if (open && $("#live details")) $("#live details").open = true;
    scroll();
  }
  function history() {
    const recent = $("#recent");
    recent.hidden = !state.history?.length || state.offline;
    $("#recents").replaceChildren(...state.history.map(c => {
      const row = button(c.title, () => send("open", { id: c.id }), "chat");
      const date = new Date(c.updated_at);
      const time = date.toDateString() === new Date().toDateString()
        ? date.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
        : `${date.getMonth() + 1}/${date.getDate()}`;
      row.append(el("span", c.title), el("time", time));
      return row;
    }));
  }
  function banner() {
    $("#pending").hidden = !state.pending;
    $("#pending span").textContent = state.pending ? "等待你处理 · " + state.pending : "";
    const aside = $("aside");
    aside.hidden = !(state.error || state.notice);
    aside.classList.toggle("error", !!state.error);
    $("aside span").textContent = state.error || state.notice || "";
    $("#retry").hidden = !state.error || !!state.live;
  }
  function scope() {
    $("#project strong").textContent = state.space || state.folder || "项目对话";
    const bar = $("#scope");
    bar.replaceChildren();
    if (state.offline) { bar.hidden = true; return; }
    if (state.editor.branch) {
      const branch = el("span", state.editor.branch);
      branch.title = state.editor.branch;
      bar.append(icon("branch"), branch);
    }
    if (!state.space) {
      const choose = button("为当前文件夹指定仓库空间", () => send("project"));
      choose.textContent = "选择仓库";
      bar.append(el("span", "对话存到个人空间"));
      if (state.folder) bar.append(choose);
    } else if (state.folder && state.folder !== state.space) {
      bar.append(el("span", (state.editor.branch ? "· " : "") + state.folder));
    }
    if (state.id) {
      const open = button("在网页中打开对话", () => send("web"), "external");
      open.className = "open-web";
      bar.append(open);
    }
    bar.hidden = !bar.childElementCount;
    $("#project").title = [state.folder, state.space, "切换项目"].filter(Boolean).join(" · ");
  }
  function editor() {
    const { file, selection } = state.editor;
    $("#selection").hidden = !selection;
    $("#explain").hidden = !file;
    $("#explain span").textContent = selection ? "解释选中的代码" : "解释当前文件";
    $("#test").hidden = !selection;
    $("#overview").hidden = !state.folder;
    scope();
  }
  function chips() {
    const root = $("#chips");
    root.replaceChildren();
    const file = state.editor.file;
    if (file && state.includeFile && !state.items.some(i => i.name === file || (i.kind === "snippet" && i.name.startsWith(file + ":")))) {
      const auto = el("div", "", "chip auto");
      const add = button(`只发送路径 ${file}，点击附上文件内容`, () => send("current"), "file");
      add.append(el("span", file));
      auto.append(add, button("不带当前文件路径", () => send("toggleFile"), "close"));
      root.append(auto);
    }
    for (const [index, i] of state.items.entries()) {
      const node = el("div", "", "chip");
      if (i.preview) {
        const img = el("img");
        img.src = i.preview;
        img.alt = i.name;
        node.append(img);
      } else node.append(icon(i.kind === "snippet" ? "code" : i.kind === "skill" ? "skill" : "attach"));
      node.title = [i.name, i.text?.slice(0, 500) ?? i.description ?? `${(i.size / 1024).toFixed(1)} KB`].join("\n");
      if (i.preview || i.text || i.description) {
        const show = button(`预览 ${i.name}`, () => preview(i.name, i.preview, i.preview ? "" : i.text || i.description));
        show.className = "preview";
        show.append(...Array.from(node.childNodes), el("span", i.name));
        node.append(show);
      } else node.append(el("span", i.name));
      node.append(button(`移除 ${i.name}`, () => send("remove", { index }), "close"));
      root.append(node);
    }
    if (file && !state.includeFile) {
      const restore = button("恢复附带当前文件路径", () => send("toggleFile"), "file");
      restore.append(el("span", "添加路径"));
      root.append(restore);
    }
  }
  function submitState() {
    const stopping = !!state.live;
    const busy = state.sending || reading || state.loading || state.offline;
    submit.disabled = !!(busy || (stopping ? state.stopping : !input.value.trim() && !state.items.length));
    submit.title = stopping ? state.stopping ? "正在停止…" : "停止回答" : state.sending ? "正在发送…" : "发送 (Enter)";
    submit.setAttribute("aria-label", submit.title);
    submit.querySelector("use").setAttribute("href", stopping ? "#stop" : "#send");
  }
  function resize() {
    input.rows = 2;
    const lh = parseFloat(getComputedStyle(input).lineHeight) || 20;
    input.rows = Math.min(12, Math.max(3, Math.ceil((input.scrollHeight - 16) / lh)));
  }
  function composer() {
    editor();
    chips();
    banner();
    for (const [action, label, title] of [
      ["backend", state.backend || "自动选择", "切换后端"],
      ["model", state.model || "默认模型", "切换模型"],
    ]) {
      const b = $(`[data-action="${action}"]`);
      b.title = `${title} · ${label}`;
      b.querySelector("span").textContent = label;
      b.setAttribute("aria-label", b.title);
    }
    $("#controls button:last-child").title = state.server ? `已连接 ${state.server}，点击更换` : "连接 omem";
    input.disabled = !!state.offline;
    input.readOnly = !!state.sending;

    document.querySelectorAll("button[data-action]").forEach(b => {
      b.disabled = !["connect", "refresh", "work", "dismiss"].includes(b.dataset.action) && (state.offline || !!state.sending);
    });
    resize();
    submitState();
  }
  function render() {
    $("#loading").hidden = !state.loading;
    $("#earlier").hidden = !state.earlier;
    $("#welcome").hidden = !!(state.loading || state.messages?.length || state.live);
    $("#offline").hidden = !state.offline;
    $("#starters").hidden = !!state.offline;
    $("#intro h1").textContent = state.offline ? "连接 omem" : state.folder ? "和 omem 聊项目" : "和 omem 对话";
    history();
    $("#messages").replaceChildren(...(state.messages ?? []).map(m => article(m)));
    composer();
    paintLive();
  }

  window.addEventListener("message", ({ data }) => {
    if (!data || !(data.epoch >= state.epoch)) return;
    if (data.type === "image") {
      objectUrl = URL.createObjectURL(new Blob([data.bytes], { type: data.mime }));
      return preview(data.name, objectUrl, "");
    }
    if (data.type === "focus") return input.focus();
    if (data.type === "insert") return insert(data.text);
    const reset = data.epoch !== state.epoch || state.id !== data.id;
    if ((data.type === "state" && reset) || data.type === "offline") dialog.close();
    if (data.type === "offline") {
      input.value = "";
      state = { ...data, history: [], items: [], editor: {}, offline: true };
      render();
      return;
    }
    // A complete snapshot clears omitted fields (including the finished stream). Never let a
    // delayed attachment or editor update replace text the user has typed in the meantime.
    const wasSending = state.sending;
    const extending = data.type === "state" && !reset && state.earlier && data.messages?.length > state.messages.length && main.scrollTop < 50;
    const distance = extending ? main.scrollHeight - main.scrollTop : 0;
    if (data.type === "state" && (reset || wasSending || state.offline)) input.value = data.text || "";
    state = data.type === "state" ? { ...data, offline: false } : { ...state, ...data };
    switch (data.type) {
      case "live": paintLive(); break;
      case "history": history(); banner(); break;
      case "draft": composer(); break;
      case "editor": editor(); break;
      case "state":
        if (reset) sticky = true;
        render();
        if (extending) main.scrollTop = main.scrollHeight - distance;
        if (wasSending || (reset && !state.id)) input.focus();
        break;
    }
  });
  function draft() {
    state.text = input.value;
    send("draft", { text: input.value });
    resize();
    submitState();
  }
  function insert(text) {
    input.focus();
    input.setRangeText(text, input.selectionStart, input.selectionEnd, "end");
    draft();
  }
  input.addEventListener("input", draft);
  function submitText() {
    if (submit.disabled || state.live) return;
    submit.disabled = true;
    sticky = true;
    send("send", { text: input.value });
  }
  submit.onclick = () => state.live ? send("stop") : submitText();
  input.addEventListener("keydown", e => {
    if (e.isComposing || e.keyCode === 229 || state.sending) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitText();
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      const before = input.value.slice(0, input.selectionStart);
      if (e.key === "@" && (!before || /\s$/.test(before))) {
        e.preventDefault();
        send("file");
      } else if (e.key === "/" && !input.value) {
        e.preventDefault();
        send("slash");
      }
    }
  });
  for (const node of document.querySelectorAll("[data-action]")) {
    if (node.title) node.setAttribute("aria-label", node.title);
    node.onclick = () => send(node.dataset.action);
  }
  $("#overview").onclick = () => insert("帮我梳理这个项目的目录结构、主要入口和核心流程。");
  $("#explain").onclick = () => {
    insert(state.editor.selection ? "解释这段代码的作用和调用关系。" : "解释这个文件的职责和主要逻辑。");
    send(state.editor.selection ? "selection" : "current");
  };
  $("#test").onclick = () => {
    insert("为选中的代码补充测试，覆盖正常情况和边界条件。");
    send("selection");
  };
  async function files(list) {
    if (state.offline || state.sending || !list?.length) return;
    const epoch = state.epoch, id = state.id;
    ++reading;
    submitState();
    try {
      for (const file of Array.from(list)) {
        if (file.size > 50 * 1024 * 1024) throw new Error(`${file.name} 超过 50 MB`);
        const bytes = await file.arrayBuffer();
        if (state.epoch !== epoch || state.id !== id) return;
        const name = file.name || (file.type.startsWith("image/") ? "粘贴的图片." + file.type.slice(6) : "附件");
        send("drop", { bytes, mime: file.type, name });
      }
    } catch (e) {
      state.error = e.message;
      banner();
    } finally {
      --reading;
      submitState();
    }
  }
  document.addEventListener("paste", e => {
    if (!e.clipboardData?.files.length) return;
    e.preventDefault();
    void files(e.clipboardData.files);
  });
  document.addEventListener("dragover", e => {
    e.preventDefault();
    $("#drop").hidden = !e.dataTransfer?.types.includes("Files");
  });
  document.addEventListener("dragleave", e => { if (!e.relatedTarget) $("#drop").hidden = true; });
  document.addEventListener("drop", e => {
    e.preventDefault();
    $("#drop").hidden = true;
    void files(e.dataTransfer?.files);
  });
  send("ready");
})();
