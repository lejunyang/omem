/**
 * Demo data for the 设计 pages (views/UiDesign*.vue), made up: 示例商城 · 退款改造. A team spec
 * `acme-base` (the repository's example spec) and the shop's `shop-web` on top of it, two proposals, a
 * brief from the design assistant, a prototype in the repository with two versions, scenes and comments,
 * and two checks with findings. scripts/doc-screens.ts calls it before the server starts.
 */
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { App } from "../src/core/app.ts";
import { run } from "../src/core/db.ts";
import { getSpace, updateSpace } from "../src/core/spaces.ts";
import { createRun } from "../src/agents/runs.ts";
import { recordCheck } from "../src/uidesign/checks.ts";
import { proposeSpecChange } from "../src/uidesign/spec-proposals.ts";
import type { Finding } from "../src/uidesign/types.ts";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

export function seedUiDesign(app: App, o: { space: string; itemId?: string; designer: string; asker: string }) {
  const specs = join(app.libraryDir, "_uidesign");
  mkdirSync(specs, { recursive: true });
  cpSync(fileURLToPath(new URL("../test/fixtures/uidesign/example-spec", import.meta.url)), join(specs, "acme-base"), { recursive: true });
  const shopWeb = join(specs, "shop-web");
  mkdirSync(join(shopWeb, "patterns"), { recursive: true });
  writeFileSync(join(shopWeb, "tokens.json"), JSON.stringify({ version: 1, color: { "refund-highlight": { light: "#FFF4E5", dark: "#3A2A12" }, primary: { light: "#1A5FD6", dark: "#4C8DFF" } } }, null, 2) + "\n");
  writeFileSync(join(shopWeb, "components.yaml"), [
    "# 示例商城在团队规范上加的（虚构）。",
    "- name: Button",
    "  overrides:",
    "    - { where: \".refund-dialog-foot\", props: { height: 32 }, reason: 退款弹窗底部按钮和输入框同高 }",
    "- name: 退款金额条",
    "  kind: custom",
    "  code: { path: \"src/blocks/RefundAmountBar\" }",
    "  use: 退款弹窗里按行展示可退金额和分摊的优惠",
    "  key: { radius: 8, pad: [12, 16, 12, 16], valueSize: 20 }",
    "",
  ].join("\n"));
  writeFileSync(join(shopWeb, "rules.yaml"), [
    "extends: acme-base",
    "rules:",
    "  - { id: contrast, level: error, min: 4.5 }",
    "exceptions:",
    "  - { rule: token-color, file: \"src/legacy/**\", reason: 旧版退款页下个月下线, by: 小林, at: \"2026-12-08\" }",
    "",
  ].join("\n"));
  writeFileSync(join(shopWeb, "README.md"), "# 示例商城 · 网页\n\n在团队规范 acme-base 之上：退款相关页面用暖色高亮可退金额；弹窗底部按钮和输入框同高。\n\n软规则：一个弹窗里只放一个主操作；金额一律右对齐、两位小数。\n");
  writeFileSync(join(shopWeb, "patterns", "refund-dialog.md"), [
    "---",
    "title: 退款弹窗",
    "when: 在订单详情里对一部分商品发起退款",
    "components: [退款金额条, Button, Table]",
    "states: [默认, 部分发货, 金额超限, 提交中, 提交失败]",
    "key: { width: 560, footHeight: 56 }",
    "---",
    "",
    "上面是按行的可退金额（退款金额条），下面是退款原因和说明，底部右侧放“取消”和“确认退款”。",
    "",
    "- 部分发货时只列已发货的行，未发货的行灰掉并写明原因。",
    "- 金额超过可退上限时，确认按钮不可点，金额条下方写一句原因。",
    "",
  ].join("\n"));

  // A spec that does not read (a scale written as a string): the page says which file and field.
  mkdirSync(join(specs, "legacy-h5"), { recursive: true });
  writeFileSync(join(specs, "legacy-h5", "tokens.json"), JSON.stringify({ version: 1, color: { primary: "#1F6FEB" }, space: "4 8 12" }, null, 2) + "\n");

  const s = getSpace(app, o.space);
  updateSpace(app, o.space, { settings: {
    ...s.settings,
    previewCommands: [s.settings.previewCommands, "原型: pnpm dev:mock"].filter(Boolean).join("\n"),
    uidesign: { spec: "shop-web", repoProto: { command: "原型", sceneParam: "__mock=preset:{scene}", scenes: ["mock/scenes/**/*.ts"], paths: ["src/pages/refund/**", "mock/**"], quickCheck: "pnpm typecheck" } },
  } });

  // Two proposals: a spacing token the checks keep tripping on, and a rule's level.
  const by = { userId: "owner", runId: null, conversationId: null };
  proposeSpecChange(app, { space: o.space, change: { kind: "token", path: "space", value: [0, 4, 8, 12, 16, 20, 24, 32, 48], reason: "退款弹窗和订单详情里 20px 的间距出现了 14 次，设计稿也用 20：把它加进间距档位，不再逐个记例外。", evidence: [] } }, by);
  proposeSpecChange(app, { space: o.space, spec: "acme-base", change: { kind: "rule", value: { id: "text-overflow", level: "warn" }, reason: "表格里的长商品名设计上就是省略的，组件库的省略号在虚拟滚动里会丢，先降成提醒，等组件库修好再改回错误。", evidence: [] } }, by);

  // The brief the design assistant handed the designer.
  const briefId = "udb_demo_refund";
  const body = {
    background: "订单详情页要支持“部分退款”：客服在群里问，用户只退一部分已发货的商品时，弹窗里怎么展示可退金额和分摊的优惠。",
    flow: "订单详情 → 点“退款” → 弹窗里勾选要退的商品行 → 看到可退金额（扣掉分摊的满减）→ 填原因 → 确认退款 → 回到订单详情，顶部出现退款进度。",
    states: ["默认", "部分发货", "金额超限", "提交中", "提交失败"],
    options: [
      { label: "金额条放在商品表格上方", note: "先看到总额，再勾选商品；和现有的退款列表顶部一致。" },
      { label: "每行右侧直接写可退金额", note: "逐行看得清，但窄屏上表格会挤。" },
    ],
  };
  run(app.db, `insert into uidesign_briefs(id,space_id,run_id,conversation_id,chat_id,asked_by,item_id,designer,requester,title,covered,pattern,decide,body,status,ask_id,overturned,decision,asked_at,lead_ms,created_at,updated_at,decided_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,null,0,?,?,?,?,?,?)`,
    briefId, o.space, null, null, null, o.asker, o.itemId ?? null, o.designer, "owner", "退款弹窗里怎么展示部分退款的金额", "choice", "refund-dialog",
    "可退金额放在哪：表格上方的一条，还是每行右侧", JSON.stringify(body), "decided", "金额条放在商品表格上方；窄屏时每行只显示勾选框和商品名。", ago(60 * 26), 42 * 60_000, ago(60 * 25), ago(60 * 20), ago(60 * 20));

  // A prototype in the repository: two versions, the second confirmed.
  const protoId = "udp_demo_refund";
  const r1 = createRun(app, { kind: "agent", spaceId: o.space, title: "原型：退款弹窗（部分退款）", input: { uidesignProto: protoId } });
  const r2 = createRun(app, { kind: "agent", spaceId: o.space, title: "原型：退款弹窗（部分退款）（接着改）", input: { uidesignProto: protoId } });
  for (const r of [r1, r2]) run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", ago(60), r.id);
  const scene = (name: string, title: string, page: { errors: number; warns: number; top: string[] } | null, opened = true) => ({
    name, title, path: `/orders/10086?__mock=preset:${name}`, url: null, opened, ...(opened ? {} : { note: "返回 500：场景里缺订单详情接口的变体" }),
    shot: null, page: page ? { ...page, nodes: 412 } : null,
  });
  const checks = (lintErrors: number, pages: { errors: number; warns: number }, failed: number) => ({
    quick: { command: "pnpm typecheck", ok: true, code: 0, ms: 14_200, tail: "" },
    lint: { errors: lintErrors, warns: 2, files: 4, text: "" },
    pages: { captured: 3 - failed, ...pages },
    scenes: { total: 3, opened: 3 - failed, failed, unchecked: 0 },
  });
  const v1Scenes = [scene("default", "默认", { errors: 2, warns: 1, top: ["spacing-scale", "token-color"] }), scene("partial", "部分发货", { errors: 1, warns: 0, top: ["spacing-scale"] }), scene("over-limit", "金额超限", null, false)];
  const v2Scenes = [scene("default", "默认", { errors: 0, warns: 1, top: ["contrast"] }), scene("partial", "部分发货", { errors: 0, warns: 0, top: [] }), scene("over-limit", "金额超限", { errors: 0, warns: 1, top: ["text-overflow"] })];
  const files = ["src/pages/refund/RefundDialog.vue", "src/pages/refund/RefundAmountBar.vue", "mock/scenes/refund.ts", "src/pages/order/OrderDetail.vue"];
  run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at,stage,stages,promote,promote_run_id)
    values(?,?,?,?,?,?,null,?,?,?,'repo',?,?,'confirmed',2,2,null,?,?,null,?,?,?,'confirmed',?,null,null)`,
    protoId, o.space, o.space, "退款弹窗（部分退款）", "订单详情页加“部分退款”：弹窗里勾选已发货的商品行，按行显示可退金额（扣掉分摊的满减），金额超限时不能提交。三个场景：默认、部分发货、金额超限。",
    "owner", o.itemId ?? null, briefId, o.designer, `proto/${protoId}`, "a1b2c3d4e5", r1.id, r2.id,
    JSON.stringify({ done: "订单详情的“退款”按钮打开新的退款弹窗：上方金额条，下方商品表格可勾选；三个 Mock 场景。", notDone: "退款进度条和退款记录列表没做。", apis: [{ method: "POST", path: "/api/refunds/preview", request: "{ orderId, lines: [{ lineId, qty }] }", response: "{ amountCents, coupons: [{ id, shareCents }] }", note: "按行分摊的优惠由后端算" }], deviations: ["金额超限时不弹 toast，改成金额条下方一行红字（设计同学定的）"], version: 2, at: ago(60 * 3) }),
    ago(60 * 24), ago(60 * 2), JSON.stringify([{ stage: "confirmed", by: o.designer, via: "person", at: ago(60 * 2), version: 2, commit: "9f8e7d6c5b4a" }]));
  const version = (seq: number, runId: string, note: string, scenes: unknown, c: unknown, failing: boolean, at: string, confirmed: boolean) =>
    run(app.db, `insert into uidesign_proto_versions(id,proto_id,seq,commit_sha,run_id,note,scenes,checks,files,failing,ask_ids,confirmed_by,confirmed_at,created_at,updated_at)
      values(?,?,?,?,?,?,?,?,?,?,'[]',?,?,?,?)`, `udv_demo_${seq}`, protoId, seq, seq === 1 ? "4c3b2a190807" : "9f8e7d6c5b4a", runId, note, JSON.stringify(scenes), JSON.stringify(c), JSON.stringify(files),
      failing ? 1 : 0, confirmed ? o.designer : null, confirmed ? ago(60 * 2) : null, at, at);
  version(1, r1.id, "第一版：订单详情的“退款”按钮打开新弹窗，金额条在表格上方；默认和部分发货两个场景能看，金额超限的 Mock 还缺订单详情接口。", v1Scenes, checks(3, { errors: 3, warns: 1 }, 1), true, ago(60 * 22), false);
  version(2, r2.id, "按批注改：间距换成档位里的 16 / 24，金额条用 refund-highlight 底色；补了金额超限的场景，超限时金额条下方写一行原因、确认按钮不可点。", v2Scenes, checks(0, { errors: 0, warns: 2 }, 0), false, ago(60 * 3), true);

  const comment = (seq: number, ver: number, sceneName: string | null, text: string, who: { user: string | null; name: string }, source: string, status: string, fixedIn: number | null, reply: string | null, at: string, selector: string | null = null) =>
    run(app.db, `insert into uidesign_comments(id,proto_id,space_id,seq,version,scene,selector,anchor,shot_id,body,images,author_user,author_key,author_name,source,status,batch_run,fixed_in,reply,reply_at,created_at,updated_at)
      values(?,?,?,?,?,?,?,null,null,?,'[]',?,null,?,?,?,null,?,?,?,?,?)`, `udc_demo_${seq}`, protoId, o.space, seq, ver, sceneName, selector, text, who.user, who.name, source, status, fixedIn, reply, reply ? at : null, at, at);
  comment(1, 1, "default", "金额条和表格之间的间距太挤了，按规范用 24。", { user: o.designer, name: "小林" }, "preview", "done", 2, "间距改成 24（space 档位）。", ago(60 * 20), ".refund-dialog > .amount-bar");
  comment(2, 1, "partial", "未发货的行灰掉以后，最好在行尾写一句“未发货，不能退”。", { user: "owner", name: "本人" }, "web", "done", 2, "行尾加了灰字说明。", ago(60 * 19));
  comment(3, 1, null, "金额超限的场景打不开，先补上。", { user: null, name: "产品小王" }, "lark", "done", 2, "补了订单详情接口的 Mock 变体。", ago(60 * 18));
  comment(4, 2, "default", "确认按钮的禁用态对比度有点低，看看能不能用规范里的 text-secondary。", { user: o.designer, name: "小林" }, "preview", "open", null, null, ago(60 * 1), ".refund-dialog-foot .acme-btn-primary");
  comment(5, 2, "over-limit", "超限提示的文案改成“最多可退 ¥128.40”，带上具体金额。", { user: null, name: "产品小王" }, "lark", "open", null, null, ago(40));

  // Two checks: the source check when a coding task was handed in, and a page check of a scene.
  const src: Finding[] = [
    { id: "src:1", rule: "spacing-scale", layer: "source", level: "error", file: "src/pages/refund/RefundDialog.vue", line: 142, expected: "0 4 8 12 16 24 32 48 中的一档", actual: "20px", delta: 4, fix: "换成 24（`space` 档位），或用 `--space-6`", status: "open" },
    { id: "src:2", rule: "spacing-scale", layer: "source", level: "error", file: "src/pages/refund/RefundDialog.vue", line: 158, expected: "0 4 8 12 16 24 32 48 中的一档", actual: "14px", delta: 2, fix: "换成 12 或 16", status: "open" },
    { id: "src:3", rule: "token-color", layer: "source", level: "error", file: "src/pages/refund/RefundAmountBar.vue", line: 31, expected: "颜色 token", actual: "#fff3e0", fix: "换成 `refund-highlight`（#FFF4E5，差 3）", status: "open" },
    { id: "src:4", rule: "raw-control", layer: "source", level: "warn", file: "src/pages/refund/RefundDialog.vue", line: 87, expected: "Button", actual: "<button class=\"link-btn\">", fix: "用 `@acme/ui` 的 Button（type=link）", status: "open" },
    { id: "src:5", rule: "font-scale", layer: "source", level: "warn", file: "src/pages/order/OrderDetail.vue", line: 410, expected: "12 14 16 20 24", actual: "13px", fix: "换成 12 或 14", status: "ignored", note: "旧页面，下个月整页换掉" },
  ];
  recordCheck(app, { spaceId: o.space, runId: r1.id, workId: r1.id, taskSeq: 2, kind: "source", target: `task:${r1.id}:T2`, spec: "shop-web", outcome: "blocked", findings: src, summary: { files: 3 }, by: "host" });
  const page: Finding[] = [
    { id: "page:contrast:n1:color", rule: "contrast", layer: "rule", level: "error", node: ".refund-dialog-foot > button.acme-btn.acme-btn-primary[disabled]", expected: "对比度 ≥ 4.5", actual: "2.9", fix: "禁用态文字用 `text-secondary`", status: "open" },
    { id: "page:text-overflow:n2:text", rule: "text-overflow", layer: "rule", level: "warn", node: ".acme-table-row:nth-of-type(3) > td.goods-name", expected: "省略号或换行", actual: "被裁掉", fix: "加 `text-overflow: ellipsis` 或允许两行", status: "open" },
    { id: "page:pattern-consistency:n3:pad", rule: "pattern-consistency", layer: "rule", level: "design", node: ".amount-bar", expected: "pad 12 16 12 16（退款金额条的样板）", actual: "pad 12 20 12 20", fix: "照样板改，或更新样板", status: "open" },
  ];
  recordCheck(app, { spaceId: o.space, runId: r2.id, kind: "page", target: `http://127.0.0.1:5173/pv/pvdemo/orders/10086?__mock=preset:default#scene=default`, scene: "default", spec: "shop-web", outcome: "errors", findings: page, summary: { nodes: 412 }, by: "owner" });
  return { protoId, briefId };
}
