// shots.mjs 里「选择」页「走查」分段的几张：还没走查、走查中、有结果（选中一条，页面上框出元素）、忽略的小表单、
// 出错（空间还没有设计规范），以及页面上的标记（overlay-walk）。
// 假 omem 的 POST /api/uidesign/walk 照真接口的形状回答：不带快照时给认组件的规则，带快照时从真的采集结果里
// 挑几个元素出问题（选择器是页面上真的，点了能框出来）。演示数据：示例商城 · 退款改造，规范 example-shop。

/** 假 omem 上走查的两个接口。mode：ready（照常）/ no-spec（空间没有规范）；delayMs：带快照的那一次晚这么久回答。 */
export function createWalkApi() {
  const api = { mode: "ready", delayMs: 0, ignored: new Set() };
  const space = { id: "refund", name: "退款改造" };
  api.handle = (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path !== "/api/uidesign/walk" && path !== "/api/uidesign/findings/status") return false;
    void (async () => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      const send = (status, value) => {
        if (res.destroyed) return;
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (path === "/api/uidesign/findings/status") {
        return send(200, { results: body.updates.map((u) => {
          if (u.status === "ignored") api.ignored.add(u.id);
          else api.ignored.delete(u.id);
          return { id: u.id, status: u.status, ...(u.exception ? { proposal: "usp-demo-1" } : {}) };
        }) });
      }
      if (api.mode === "no-spec") return send(200, { state: "no-spec", space, message: "空间「退款改造」还没有设计规范" });
      const target = (() => {
        const u = new URL(body.url);
        return `${u.origin}${u.pathname}`;
      })();
      if (!body.probe) {
        return send(200, { state: "ready", space, spec: "example-shop", scene: null, target, collect: { components: [{ name: "Button", classes: ["btn"], attrs: [] }] } });
      }
      if (api.delayMs) await new Promise((ok) => setTimeout(ok, api.delayMs));
      const collected = JSON.parse(body.probe);
      return send(200, done(collected, target, space, api.ignored));
    })();
    return true;
  };
  return api;
}

/** 从采集结果里找元素：按文字或选择器的结尾 */
function findNode(root, test) {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (test(node)) return node;
    stack.push(...node.children);
  }
  return null;
}

function done(collected, target, space, ignored) {
  const root = collected.root;
  let nodes = 0;
  findNode(root, () => (nodes++, false));
  const pick = (test) => findNode(root, test);
  const title = pick((n) => n.text === "申请退款");
  const card = pick((n) => n.sel.endsWith("#refund-card") || n.sel === "#refund-card");
  const desc = pick((n) => n.tag === "p" && (n.text ?? "").startsWith("订单"));
  const submit = pick((n) => (n.sel ?? "").includes("#submit"));
  const cancel = pick((n) => (n.sel ?? "").includes("#cancel"));
  const header = pick((n) => n.tag === "header");
  const row = (id, node, rest) => node ? [{ id, check: "uck-demo-page", kind: "page", layer: "rule", status: ignored.has(id) ? "ignored" : "open", sel: node.sel, tag: node.tag, ...(node.text ? { text: node.text.slice(0, 80) } : {}), ...(node.comp ? { comp: node.comp.name } : {}), ...rest }] : [];
  const findings = [
    ...row("ufd-1", title, { rule: "font-scale", level: "error", expected: "字号 16 / 20 / 24", actual: "字号 18px", fix: "改成档位里的 20px（font.size）" }),
    ...row("ufd-2", card, { rule: "spacing-scale", level: "error", expected: "间距档 0 / 4 / 8 / 12 / 16 / 24 / 32 / 48", actual: "左内边距 24px、上内边距 20px", fix: "上内边距改成 16px 或 24px" }),
    ...row("ufd-3", submit, { rule: "token-color", level: "error", expected: "颜色用 token", actual: "背景色：#2f5bd3", fix: "换成 token primary（#1F6FEB）" }),
    ...row("ufd-4", desc, { rule: "contrast", level: "warn", expected: "对比度 ≥ 4.5", actual: "对比度 4.1（#7a7f88 在 #ffffff 上）", fix: "换成 text-secondary" }),
    ...row("ufd-5", cancel, { rule: "component-override", level: "warn", expected: "Button 的样式不改", actual: "圆角 8px（组件默认 4px）", fix: "去掉覆盖，或在 components.yaml 的 overrides 里登记" }),
    ...row("ufd-6", header, { rule: "token-color", level: "error", expected: "颜色用 token", actual: "描边颜色：#e4e1da", fix: "换成 token border（#D1D9E0）", status: "ignored", note: "顶栏沿用旧品牌色" })
  ];
  const open = findings.filter((f) => f.status === "open");
  const count = (level) => open.filter((f) => f.level === level).length;
  return {
    state: "done", space, spec: "example-shop", scene: null, target, url: collected.url, nodes, probe: "prb-demo-1",
    page: { id: "uck-demo-page", outcome: count("error") ? "errors" : "warned", summary: { error: count("error"), warn: count("warn"), design: 0, ignored: findings.length - open.length, nodes } },
    findings
  };
}

export async function shootWalk({ browser, extUrl, shoot, wanted, omemUrl, origin, api }) {
  if (!["side-walk", "overlay-walk"].some((name) => wanted(name))) return;
  const side = await browser.newPage();
  const page = await browser.newPage();
  const pageUrl = `${origin}/e2e/pick-fixture.html`;
  await side.goto(extUrl("sidepanel.html"));
  await side.evaluate((url) => chrome.storage.local.set({
    "omem.connections": [{ id: "c-demo", name: "本机 omem", kind: "local", url, token: "om_demo", space: "refund", createdAt: 1 }],
    "omem.connection.active": "c-demo",
    "omem.sidepanel.view": "pick",
    "omem.here.settings": { allowAll: true }
  }), omemUrl);
  await page.setViewportSize({ width: 1100, height: 720 });
  await page.goto(pageUrl);
  await page.bringToFront();
  await page.waitForTimeout(300);
  await side.bringToFront();
  await side.reload();
  await side.locator(".omem-dot.is-ok").waitFor({ timeout: 10_000 });
  await side.getByTestId("pick-segment").getByText("走查").click();
  await side.getByTestId("walk-panel").waitFor();
  const widths = [320, 400];
  const shots = async (name, ready) => {
    for (const width of widths) {
      await side.setViewportSize({ width, height: 760 });
      await ready?.();
      await side.waitForTimeout(300);
      await shoot(side, `side-walk-${width}${name}`);
    }
  };

  await shots("-empty");

  // 走查中：假 omem 晚几秒回答，截“检查”那一步
  api.delayMs = 6000;
  await side.getByTestId("walk-start").click();
  await side.getByTestId("walk-progress").waitFor({ timeout: 10_000 });
  await side.locator(".walk-steps li.is-now", { hasText: "检查" }).waitFor({ timeout: 10_000 }).catch(() => console.log("走查：没有等到“检查”那一步"));
  await shots("-running");
  api.delayMs = 0;
  await side.getByTestId("walk-summary").waitFor({ timeout: 15_000 });

  // 有结果：选中第一组的第一条（页面上框出元素）
  await side.getByTestId("walk-item-select").first().click();
  await side.waitForTimeout(400);
  await shots("");
  // 页面上的标记：框住的元素和下面那句话
  if (wanted("overlay-walk")) {
    await page.bringToFront();
    await page.mouse.move(1000, 700);
    await page.locator("omem-walk-marks .callout").waitFor({ state: "visible", timeout: 5000 }).catch(() => console.log("走查：页面上没有等到标记"));
    await page.waitForTimeout(200);
    await shoot(page, "overlay-walk");
    await side.bringToFront();
  }

  // 忽略的小表单：勾“记成例外”、写理由
  await side.locator(".walk-item.is-selected").getByTestId("walk-ignore").click();
  await side.getByTestId("walk-ignore-note").fill("退款卡片沿用旧版的 20px 上边距，下个版本统一");
  await side.locator(".walk-item.is-selected").getByTestId("walk-ignore-exception").click();
  await shots("-ignore", () => side.locator(".walk-item.is-selected").scrollIntoViewIfNeeded());

  // 出错：空间还没有设计规范
  api.mode = "no-spec";
  await side.getByTestId("walk-start").click();
  await side.getByTestId("walk-error").waitFor({ timeout: 10_000 });
  await shots("-error");
  api.mode = "ready";
  api.ignored.clear();
  await page.close();
  await side.close();
}
