/**
 * Demo data for the 设计 pages (modules/uidesign/views/UiDesign*.vue), made up: 示例商城 · 退款改造. A team spec
 * `acme-base` (the repository's example spec) and the shop's `shop-web` on top of it, a mobile spec
 * `shop-h5` the shop uses for its H5 folders and pages (`uidesign.specs`), two proposals, a
 * brief from the design assistant, a prototype in the repository with two versions, scenes and comments,
 * two checks with findings; style patches on the prototype (one written back, one that could not be),
 * a second prototype already turned into production code with its comparisons (one with node pairs and
 * findings in every layer), a style-only delegation from the check page, and enough briefs and
 * prototypes for the data page's 界面设计 block. scripts/doc-screens.ts calls it before the server starts.
 */
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import type { App } from "../src/core/app.ts";
import { all, run } from "../src/core/db.ts";
import { getSpace, updateSpace } from "../src/core/spaces.ts";
import { createRun, setRunOutput } from "../src/kernel/agent/run/runs.ts";
import { recordCheck } from "../src/loops/uidesign/checks.ts";
import { pageKey, savePairs } from "../src/loops/uidesign/compare-check.ts";
import { saveProbe } from "../src/loops/uidesign/probe/store.ts";
import { createPairingCode, notePairingSeen, redeemPairingCode } from "../src/loops/uidesign/figma-plugin/pairing.ts";
import { proposeSpecChange } from "../src/loops/uidesign/spec-proposals.ts";
import type { Finding, Probe, ProbeNode } from "../src/loops/uidesign/types.ts";

const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

/** The owner's Figma plugin, paired once and last seen with the refund design open (账号页 → Figma 插件). */
export async function seedFigmaPlugin(app: App) {
  const { code } = await createPairingCode(app, "owner", "设计稿电脑");
  const { pairingId } = await redeemPairingCode(app, code);
  await notePairingSeen(app, pairingId, { fileName: "示例商城 · 退款改造", page: "退款详情", version: "0.1.0" });
}

export async function seedUiDesign(app: App, o: { space: string; itemId?: string; designer: string; asker: string }) {
  await seedFigmaPlugin(app);
  const specs = join(app.libraryDir, "_uidesign");
  mkdirSync(specs, { recursive: true });
  cpSync(fileURLToPath(new URL("../test/fixtures/uidesign/example-spec", import.meta.url)), join(specs, "acme-base"), { recursive: true });
  cpSync(fileURLToPath(new URL("../test/fixtures/uidesign/example-spec-mobile", import.meta.url)), join(specs, "shop-h5"), { recursive: true });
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

  const s = await getSpace(app, o.space);
  await updateSpace(app, o.space, { settings: {
    ...s.settings,
    previewCommands: [s.settings.previewCommands, "原型: pnpm dev:mock"].filter(Boolean).join("\n"),
    uidesign: { spec: "shop-web", specs: [{ spec: "shop-h5", label: "移动端 H5", paths: ["wap/**"], pages: ["/m/**"], maxWidth: 500 }], fixPaths: ["src/pages/**", "src/blocks/**", "src/styles/**"], repoProto: { command: "原型", sceneParam: "__mock=preset:{scene}", scenes: ["mock/scenes/**/*.ts"], paths: ["src/pages/refund/**", "mock/**"], quickCheck: "pnpm typecheck" } },
  } });

  // Two proposals: a spacing token the checks keep tripping on, and a rule's level.
  const by = { userId: "owner", runId: null, conversationId: null };
  await proposeSpecChange(app, { space: o.space, change: { kind: "token", path: "space", value: [0, 4, 8, 12, 16, 20, 24, 32, 48], reason: "退款弹窗和订单详情里 20px 的间距出现了 14 次，设计稿也用 20：把它加进间距档位，不再逐个记例外。", evidence: [] } }, by);
  await proposeSpecChange(app, { space: o.space, spec: "acme-base", change: { kind: "rule", value: { id: "text-overflow", level: "warn" }, reason: "表格里的长商品名设计上就是省略的，组件库的省略号在虚拟滚动里会丢，先降成提醒，等组件库修好再改回错误。", evidence: [] } }, by);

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
  await run(app.db, `insert into uidesign_briefs(id,space_id,run_id,conversation_id,chat_id,asked_by,item_id,designer,requester,title,covered,pattern,decide,body,status,ask_id,overturned,decision,asked_at,lead_ms,created_at,updated_at,decided_at)
    values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,null,0,?,?,?,?,?,?)`,
    briefId, o.space, null, null, null, o.asker, o.itemId ?? null, o.designer, "owner", "退款弹窗里怎么展示部分退款的金额", "choice", "refund-dialog",
    "可退金额放在哪：表格上方的一条，还是每行右侧", JSON.stringify(body), "decided", "金额条放在商品表格上方；窄屏时每行只显示勾选框和商品名。", ago(60 * 26), 42 * 60_000, ago(60 * 25), ago(60 * 20), ago(60 * 20));

  // The first version was delivered. The second is confirmed and ready for a new delegation.
  const protoId = "udp_demo_refund";
  const previous = await createRun(app, {
    userId: "owner", kind: "code", spaceId: o.space, title: "原型转正：退款弹窗第一版",
    input: { task: "把退款弹窗第一版迁成正式代码", repos: [o.space], uidesignPromote: { protoId, version: 1 } },
  });
  await run(app.db, "update runs set status = 'done', created_at = ?, finished_at = ? where id = ?", ago(60 * 20), ago(60 * 16), previous.id);
  await setRunOutput(app, previous.id, { verdict: "approved", appliedAt: ago(60 * 15), worktrees: [{ space: o.space, branch: "feat/refund-dialog", commits: true }] });
  const r1 = await createRun(app, { userId: "owner", kind: "agent", spaceId: o.space, title: "原型：退款弹窗（部分退款）", input: { uidesignProto: protoId } });
  const r2 = await createRun(app, { userId: "owner", kind: "agent", spaceId: o.space, title: "原型：退款弹窗（部分退款）（接着改）", input: { uidesignProto: protoId } });
  for (const r of [r1, r2]) await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", ago(60), r.id);
  // Page probes of the second version's scenes (the baseline of a comparison once confirmed).
  const v2Probes: Record<string, string> = {};
  for (const name of ["default", "partial", "over-limit"]) v2Probes[name] = saveProbe(app, r2.id, refundProbe(`/pv/pvdemo/orders/10086?__mock=preset:${name}`, name), o.space);
  // The page check of the default scene, kept as a check the version's scene links to.
  const page: Finding[] = [
    { id: "page:contrast:n1:color", rule: "contrast", layer: "rule", level: "warn", node: ".refund-dialog-foot > button.acme-btn.acme-btn-primary[disabled]", expected: "对比度 ≥ 4.5", actual: "2.9", fix: "禁用态文字用 `text-secondary`", status: "open" },
    { id: "page:text-overflow:n2:text", rule: "text-overflow", layer: "rule", level: "warn", node: ".acme-table-row:nth-of-type(3) > td.goods-name", expected: "省略号或换行", actual: "被裁掉", fix: "加 `text-overflow: ellipsis` 或允许两行", status: "open" },
    { id: "page:pattern-consistency:n3:pad", rule: "pattern-consistency", layer: "rule", level: "design", node: ".amount-bar", expected: "pad 12 16 12 16（退款金额条的样板）", actual: "pad 12 20 12 20", fix: "照样板改，或更新样板", status: "open" },
  ];
  const pageCheck = await recordCheck(app, { spaceId: o.space, runId: r2.id, kind: "page", target: `http://127.0.0.1:5173/pv/pvdemo/orders/10086?__mock=preset:default#scene=default`, scene: "default", spec: "shop-web", probeId: v2Probes.default, outcome: "warned", findings: page.filter((f) => f.rule !== "text-overflow"), summary: { nodes: 412 }, by: "owner" });
  const scene = (name: string, title: string, page: { errors: number; warns: number; top: string[] } | null, opened = true, probe: string | null = null, check: string | null = null) => ({
    name, title, path: `/orders/10086?__mock=preset:${name}`, url: null, opened, ...(opened ? {} : { note: "返回 500：场景里缺订单详情接口的变体" }),
    shot: null, page: page ? { ...page, nodes: 412, ...(check ? { check } : {}) } : null, probe,
  });
  const checks = (lintErrors: number, pages: { errors: number; warns: number }, failed: number) => ({
    quick: { command: "pnpm typecheck", ok: true, code: 0, ms: 14_200, tail: "" },
    lint: { errors: lintErrors, warns: 2, files: 4, text: "" },
    pages: { captured: 3 - failed, ...pages },
    scenes: { total: 3, opened: 3 - failed, failed, unchecked: 0 },
  });
  const v1Scenes = [scene("default", "默认", { errors: 2, warns: 1, top: ["spacing-scale", "token-color"] }), scene("partial", "部分发货", { errors: 1, warns: 0, top: ["spacing-scale"] }), scene("over-limit", "金额超限", null, false)];
  const v2Scenes = [
    scene("default", "默认", { errors: 0, warns: 1, top: ["contrast"] }, true, v2Probes.default, pageCheck.id),
    scene("partial", "部分发货", { errors: 0, warns: 0, top: [] }, true, v2Probes.partial),
    scene("over-limit", "金额超限", { errors: 0, warns: 1, top: ["text-overflow"] }, true, v2Probes["over-limit"]),
  ];
  const files = ["src/pages/refund/RefundDialog.vue", "src/pages/refund/RefundAmountBar.vue", "mock/scenes/refund.ts", "src/pages/order/OrderDetail.vue"];
  await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at,stage,stages,promote,promote_run_id)
    values(?,?,?,?,?,?,null,?,?,?,'repo',?,?,'confirmed',2,2,null,?,?,null,?,?,?,'confirmed',?,?,?)`,
    protoId, o.space, o.space, "退款弹窗（部分退款）", "订单详情页加“部分退款”：弹窗里勾选已发货的商品行，按行显示可退金额（扣掉分摊的满减），金额超限时不能提交。三个场景：默认、部分发货、金额超限。",
    "owner", o.itemId ?? null, briefId, o.designer, `proto/${protoId}`, "a1b2c3d4e5", r1.id, r2.id,
    JSON.stringify({ done: "订单详情的“退款”按钮打开新的退款弹窗：上方金额条，下方商品表格可勾选；三个 Mock 场景。", notDone: "退款进度条和退款记录列表没做。", apis: [{ method: "POST", path: "/api/refunds/preview", request: "{ orderId, lines: [{ lineId, qty }] }", response: "{ amountCents, coupons: [{ id, shareCents }] }", note: "按行分摊的优惠由后端算" }], deviations: ["金额超限时不弹 toast，改成金额条下方一行红字（设计同学定的）"], version: 2, at: ago(60 * 3) }),
    ago(60 * 24), ago(60 * 2), JSON.stringify([
      { stage: "confirmed", by: o.designer, via: "person", at: ago(60 * 21), version: 1, commit: "4c3b2a190807" },
      { stage: "migrated", by: "host", via: "host", at: ago(60 * 16), version: 1, runId: previous.id },
      { stage: "integrated", by: "owner", via: "person", at: ago(60 * 14), version: 1, note: "已联调部分退款和优惠分摊。" },
      { stage: "confirmed", by: o.designer, via: "person", at: ago(60 * 2), version: 2, commit: "9f8e7d6c5b4a" },
    ]), JSON.stringify({ runId: previous.id, by: "owner", at: ago(60 * 20), version: 1, branch: "feat/refund-dialog" }), previous.id);
  const version = (seq: number, runId: string, note: string, scenes: unknown, c: unknown, failing: boolean, at: string, confirmed: boolean) =>
    run(app.db, `insert into uidesign_proto_versions(id,proto_id,seq,commit_sha,run_id,note,scenes,checks,files,failing,ask_ids,confirmed_by,confirmed_at,created_at,updated_at)
      values(?,?,?,?,?,?,?,?,?,?,'[]',?,?,?,?)`, `udv_demo_${seq}`, protoId, seq, seq === 1 ? "4c3b2a190807" : "9f8e7d6c5b4a", runId, note, JSON.stringify(scenes), JSON.stringify(c), JSON.stringify(files),
      failing ? 1 : 0, confirmed ? o.designer : null, confirmed ? ago(60 * (seq === 1 ? 21 : 2)) : null, at, at);
  await version(1, r1.id, "第一版：订单详情的“退款”按钮打开新弹窗，金额条在表格上方；默认和部分发货两个场景能看，金额超限的 Mock 还缺订单详情接口。", v1Scenes, checks(3, { errors: 3, warns: 1 }, 1), true, ago(60 * 22), true);
  await version(2, r2.id, "按批注改：间距换成档位里的 16 / 24，金额条用 refund-highlight 底色；补了金额超限的场景，超限时金额条下方写一行原因、确认按钮不可点。", v2Scenes, checks(0, { errors: 0, warns: 2 }, 0), false, ago(60 * 3), true);

  const comment = (seq: number, ver: number, sceneName: string | null, text: string, who: { user: string | null; name: string }, source: string, status: string, fixedIn: number | null, reply: string | null, at: string, selector: string | null = null, patch: unknown = null) =>
    run(app.db, `insert into uidesign_comments(id,proto_id,space_id,seq,version,scene,selector,anchor,shot_id,body,images,author_user,author_key,author_name,source,status,batch_run,fixed_in,reply,reply_at,patch,created_at,updated_at)
      values(?,?,?,?,?,?,?,null,null,?,'[]',?,null,?,?,?,null,?,?,?,?,?,?)`, `udc_demo_${seq}`, protoId, o.space, seq, ver, sceneName, selector, text, who.user, who.name, source, status, fixedIn, reply, reply ? at : null, patch ? JSON.stringify(patch) : null, at, at);
  await comment(1, 1, "default", "金额条和表格之间的间距太挤了，按规范用 24。", { user: o.designer, name: "小林" }, "preview", "done", 2, "间距改成 24（space 档位）。", ago(60 * 20), ".refund-dialog > .amount-bar");
  await comment(2, 1, "partial", "未发货的行灰掉以后，最好在行尾写一句“未发货，不能退”。", { user: "owner", name: "本人" }, "web", "done", 2, "行尾加了灰字说明。", ago(60 * 19));
  await comment(3, 1, null, "金额超限的场景打不开，先补上。", { user: null, name: "产品小王" }, "lark", "done", 2, "补了订单详情接口的 Mock 变体。", ago(60 * 18));
  await comment(4, 2, "default", "确认按钮的禁用态对比度有点低，看看能不能用规范里的 text-secondary。", { user: o.designer, name: "小林" }, "preview", "open", null, null, ago(60 * 1), ".refund-dialog-foot .acme-btn-primary");
  await comment(5, 2, "over-limit", "超限提示的文案改成“最多可退 ¥128.40”，带上具体金额。", { user: null, name: "产品小王" }, "lark", "open", null, null, ago(40));
  // Style patches tweaked on the preview page: one written back into the source, one that could not be.
  await comment(6, 1, "default", "金额条：左右内边距 20 → 16（space.16），背景色换成 refund-highlight", { user: o.designer, name: "小林" }, "preview", "done", 2,
    "写回了 src/blocks/RefundAmountBar.vue 的内边距和底色，用的 --space-16 和 --color-refund-highlight。", ago(60 * 19), ".refund-dialog > .amount-bar",
    { selector: ".refund-dialog > .amount-bar", tag: "div", text: "可退金额 ¥128.40", scope: "one", src: "src/blocks/RefundAmountBar.vue:12",
      changes: [{ prop: "padding-left", from: "20px", to: "16px", token: "space.16" }, { prop: "padding-right", from: "20px", to: "16px", token: "space.16" }, { prop: "background-color", from: "rgb(255, 243, 224)", to: "#FFF4E5", token: "color.refund-highlight" }] });
  await comment(7, 2, "default", "表格行：行高 44 → 40，商品名字号 15 → 14（font.size.14）。想让表格紧凑一点。", { user: o.designer, name: "小林" }, "preview", "open", null,
    "表格行高由 @acme/ui 的 Table 的 size 决定，单独改一行要覆盖组件内部样式（规范不允许）；要改得把整张表换成 size=small，留给设计同学定。", ago(50), "tr.acme-table-row",
    { selector: "tr.acme-table-row", tag: "tr", text: "蓝牙耳机 Pro 2", scope: "all", count: 4,
      changes: [{ prop: "height", from: "44px", to: "40px", offScale: true }, { prop: "font-size", from: "15px", to: "14px", token: "font.size.14" }],
      writeback: { state: "cannot", note: "表格行高由组件的 size 决定，单独改一行要覆盖组件内部样式（规范不允许）；要改得把整张表换成 size=small", runId: r2.id, at: ago(45) } });

  // Two checks: the source check when a coding task was handed in, and a page check of a scene.
  const src: Finding[] = [
    { id: "src:1", rule: "spacing-scale", layer: "source", level: "error", file: "src/pages/refund/RefundDialog.vue", line: 142, expected: "0 4 8 12 16 24 32 48 中的一档", actual: "20px", delta: 4, fix: "换成 24（`space` 档位），或用 `--space-6`", status: "open" },
    { id: "src:2", rule: "spacing-scale", layer: "source", level: "error", file: "src/pages/refund/RefundDialog.vue", line: 158, expected: "0 4 8 12 16 24 32 48 中的一档", actual: "14px", delta: 2, fix: "换成 12 或 16", status: "open" },
    { id: "src:3", rule: "token-color", layer: "source", level: "error", file: "src/pages/refund/RefundAmountBar.vue", line: 31, expected: "颜色 token", actual: "#fff3e0", fix: "换成 `refund-highlight`（#FFF4E5，差 3）", status: "open" },
    { id: "src:4", rule: "raw-control", layer: "source", level: "warn", file: "src/pages/refund/RefundDialog.vue", line: 87, expected: "Button", actual: "<button class=\"link-btn\">", fix: "用 `@acme/ui` 的 Button（type=link）", status: "open" },
    { id: "src:5", rule: "font-scale", layer: "source", level: "warn", file: "src/pages/order/OrderDetail.vue", line: 410, expected: "12 14 16 20 24", actual: "13px", fix: "换成 12 或 14", status: "ignored", note: "旧页面，下个月整页换掉" },
  ];
  // The branch that delegation works on: what “交给修复” offers as the branch to fix.
  await setRunOutput(app, r1.id, { worktrees: [{ space: o.space, branch: "feat/refund-dialog" }] });
  await recordCheck(app, { spaceId: o.space, runId: r1.id, workId: r1.id, taskSeq: 2, kind: "source", target: `task:${r1.id}:T2`, spec: "shop-web", outcome: "blocked", findings: src, summary: { files: 3 }, by: "host" });
  const more = await seedMore(app, o, protoId);
  return { protoId, briefId, ...more };
}

// ---- page trees (made up): what a probe of the refund dialog and of the order filter looks like -----

type NodeSpec = Partial<ProbeNode> & Pick<ProbeNode, "id" | "sel" | "tag" | "box">;
const node = (n: NodeSpec, children: ProbeNode[] = []): ProbeNode => ({ style: {}, ...n, children });
const probeOf = (url: string, scene: string, root: ProbeNode): Probe => ({ source: "server", url: `http://127.0.0.1:5173${url}`, viewport: [1440, 900], dpr: 1, scene, at: ago(60 * 3), root });

function refundProbe(url: string, scene: string): Probe {
  return probeOf(url, scene, node({ id: "r0", sel: "body", tag: "body", box: [0, 0, 1440, 900] }, [
    node({ id: "r1", sel: ".refund-dialog", tag: "div", box: [440, 120, 560, 520], style: { bg: "#FFFFFF", radius: 8, pad: [24, 24, 24, 24], dir: "column", gap: 16 } }, [
      node({ id: "r2", sel: ".refund-dialog > .amount-bar", tag: "div", text: "可退金额 ¥128.40", comp: { name: "退款金额条", custom: true }, box: [0, 0, 512, 56], style: { bg: "#FFF4E5", radius: 8, pad: [12, 16, 12, 16] }, src: "src/blocks/RefundAmountBar.vue:12" }),
      node({ id: "r3", sel: "table.acme-table", tag: "table", comp: { name: "Table" }, box: [0, 72, 512, 220] }),
      node({ id: "r4", sel: ".refund-dialog-foot", tag: "div", box: [0, 440, 512, 56], style: { dir: "row", gap: 12, justify: "flex-end" } }, [
        node({ id: "r5", sel: ".refund-dialog-foot > button.acme-btn", tag: "button", text: "取消", comp: { name: "Button", variants: { type: "default" } }, box: [300, 12, 88, 32] }),
        node({ id: "r6", sel: ".refund-dialog-foot > button.acme-btn.acme-btn-primary", tag: "button", text: "确认退款", comp: { name: "Button", variants: { type: "primary" } }, box: [400, 12, 112, 32] }),
      ]),
    ]),
  ]));
}

/** The order filter as confirmed (the prototype) and as it came out in production code (a few differences in every layer). */
function filterProbe(url: string, scene: string, production: boolean): Probe {
  const p = production;
  return probeOf(url, scene, node({ id: p ? "a0" : "f0", sel: "body", tag: "body", box: [0, 0, 1440, 900] }, [
    node({ id: p ? "a1" : "f1", sel: p ? ".order-filter-v2" : ".order-filter", tag: "form", box: [24, 88, 1392, 64], style: { dir: "row", gap: p ? 8 : 12, align: p ? "flex-start" : "center", pad: [12, 16, 12, 16] }, ...(p ? { src: "src/pages/order/OrderFilter.vue:31" } : {}) }, [
      node({ id: p ? "a2" : "f2", sel: ".order-filter input.acme-input", tag: "input", comp: { name: "Input" }, box: [16, 12, p ? 320 : 360, 40] }),
      node({ id: p ? "a3" : "f3", sel: ".order-filter .acme-select", tag: "div", comp: { name: "Select" }, box: [388, 12, 200, 40] }),
      node({ id: p ? "a4" : "f4", sel: ".order-filter button.acme-btn-primary", tag: "button", text: "查询", comp: { name: "Button", variants: { type: p ? "default" : "primary" } }, box: [600, 12, 72, 40], style: { color: p ? "#2B6DE0" : "#1A5FD6", fontSize: p ? 13 : 14 }, ...(p ? { src: "src/pages/order/OrderFilter.vue:48" } : {}) }),
      ...(p ? [node({ id: "a20", sel: ".order-filter .picked-count", tag: "span", text: "已选 3 项", box: [690, 22, 64, 20], src: "src/pages/order/OrderFilter.vue:55" })]
        : [node({ id: "f12", sel: ".order-filter button.reset", tag: "button", text: "重置", comp: { name: "Button", variants: { type: "link" } }, box: [684, 12, 56, 40] })]),
    ]),
  ]));
}

/**
 * What the newer pages show: more briefs and prototypes for the data page, a prototype already turned
 * into production code with its comparisons (node pairs, findings in every layer), and a style-only
 * delegation started from a check.
 */
async function seedMore(app: App, o: { space: string; itemId?: string; designer: string; asker: string }, mainProto: string) {
  // Briefs of each judgment: covered (one the designer overturned), uncovered.
  const brief = (id: string, title: string, covered: "yes" | "choice" | "no", status: string, overturned: boolean, leadMin: number, atMin: number) =>
    run(app.db, `insert into uidesign_briefs(id,space_id,run_id,conversation_id,chat_id,asked_by,item_id,designer,requester,title,covered,pattern,decide,body,status,ask_id,overturned,decision,asked_at,lead_ms,created_at,updated_at,decided_at)
      values(?,?,null,null,null,?,null,?,?,?,?,null,null,?,?,null,?,null,?,?,?,?,null)`,
      id, o.space, o.asker, o.designer, "owner", title, covered, JSON.stringify({ background: title, flow: "", states: [], options: [] }), status, overturned ? 1 : 0, ago(atMin + leadMin), leadMin * 60_000, ago(atMin), ago(atMin));
  await brief("udb_demo_coupon", "优惠券列表的空状态怎么画", "yes", "answered", false, 3, 60 * 50);
  await brief("udb_demo_badge", "退款中的订单用什么颜色的标签", "yes", "overturned", true, 6, 60 * 30);
  await brief("udb_demo_export", "导出账单的进度放在哪", "no", "waiting", false, 25, 60 * 8);

  // A prototype already turned into production code: its promotion delegation and the comparisons after it.
  const protoId = "udp_demo_filter";
  const promote = await createRun(app, { userId: "owner", kind: "code", spaceId: o.space, title: "原型转正：订单列表的筛选栏", input: { task: "按交付包把订单列表的筛选栏迁成正式代码", repos: [o.space] } });
  await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", ago(60 * 5), promote.id);
  await setRunOutput(app, promote.id, { verdict: "approved", worktrees: [{ space: o.space, branch: "feat/order-filter", commits: true }] });
  const pr = await createRun(app, { userId: "owner", kind: "agent", spaceId: o.space, title: "原型：订单列表的筛选栏", input: { uidesignProto: protoId } });
  await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", ago(60 * 30), pr.id);
  const confirmedProbes = { default: saveProbe(app, pr.id, filterProbe("/pv/pvdemo2/orders?__mock=preset:default", "default", false), o.space), empty: saveProbe(app, pr.id, filterProbe("/pv/pvdemo2/orders?__mock=preset:empty", "empty", false), o.space) };
  const fscene = (name: string, title: string, probe: string | null) => ({ name, title, path: `/orders?__mock=preset:${name}`, url: null, opened: true, shot: null, page: { errors: 0, warns: 0, nodes: 96, top: [] }, probe });
  const fchecks = { quick: { command: "pnpm typecheck", ok: true, code: 0, ms: 9_800, tail: "" }, lint: { errors: 0, warns: 0, files: 2, text: "" }, pages: { captured: 2, errors: 0, warns: 0 }, scenes: { total: 2, opened: 2, failed: 0, unchecked: 0 } };
  await run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at,stage,stages,promote,promote_run_id)
    values(?,?,?,?,?,?,null,null,null,?,'repo',?,?,'confirmed',3,3,null,null,?,null,null,?,?,'migrated',?,?,?)`,
    protoId, o.space, o.space, "订单列表的筛选栏", "订单列表顶部加筛选栏：关键词、订单状态、查询和重置；没有结果时显示空状态。", "owner", o.designer, `proto/${protoId}`, "a1b2c3d4e5", pr.id,
    ago(60 * 72), ago(60 * 4),
    JSON.stringify([
      { stage: "confirmed", by: o.designer, via: "person", at: ago(60 * 40), version: 3, commit: "77aa66bb55cc" },
      { stage: "migrated", by: "host", via: "host", at: ago(60 * 5), runId: promote.id },
    ]),
    JSON.stringify({ runId: promote.id, by: "owner", at: ago(60 * 20), version: 3, branch: "feat/order-filter" }), promote.id);
  for (const seq of [1, 2, 3]) {
    const scenes = seq === 3 ? [fscene("default", "默认", confirmedProbes.default), fscene("empty", "没有结果", confirmedProbes.empty)] : [fscene("default", "默认", null), fscene("empty", "没有结果", null)];
    await run(app.db, `insert into uidesign_proto_versions(id,proto_id,seq,commit_sha,run_id,note,scenes,checks,files,failing,ask_ids,confirmed_by,confirmed_at,created_at,updated_at)
      values(?,?,?,?,?,?,?,?,?,0,'[]',?,?,?,?)`, `udv_demo_f${seq}`, protoId, seq, `${seq}7aa66bb55cc`, pr.id, `第 ${seq} 版：筛选栏${seq === 3 ? "，按批注把查询按钮换成主按钮、加了重置" : ""}。`,
    JSON.stringify(scenes), JSON.stringify(fchecks), JSON.stringify(["src/pages/order/OrderFilter.vue", "mock/scenes/orders.ts"]), seq === 3 ? o.designer : null, seq === 3 ? ago(60 * 40) : null, ago(60 * (70 - seq * 10)), ago(60 * (70 - seq * 10)));
  }

  // The comparisons after it became production code: the default scene with pairs and findings in every layer, the empty one clean.
  const actual = filterProbe("/pv/pvdemo3/orders?__mock=preset:default", "default", true);
  const actualId = saveProbe(app, promote.id, actual, o.space);
  const where = pageKey(actual);
  await savePairs(app, { spaceId: o.space, baseline: `proto:${protoId}:default`, page: where.page, root: where.root, pairs: [{ expected: ".order-filter", actual: ".order-filter-v2" }], by: o.designer });
  const cmp = (rule: string, e: string, a: string, f: Omit<Finding, "id" | "rule" | "layer" | "status">): Finding => ({ id: `cmp:${rule}:${e}:${a}`, rule, layer: rule.split(".")[1] as Finding["layer"], status: "open", ...f });
  const findings: Finding[] = [
    cmp("compare.component.missing", "f12", "", { level: "error", expected: "重置", actual: "基准里有、页面里没找到" }),
    cmp("compare.component.variant", "f4", "a4", { level: "error", node: ".order-filter button.acme-btn-primary", file: "src/pages/order/OrderFilter.vue", line: 48, expected: "Button type=primary", actual: "Button type=default", fix: "查询按钮用主按钮（type=primary）" }),
    cmp("compare.style.color", "f4", "a4", { level: "error", node: ".order-filter button.acme-btn-primary", file: "src/pages/order/OrderFilter.vue", line: 48, expected: "#1A5FD6（primary）", actual: "#2B6DE0", delta: 9, fix: "用 `primary`" }),
    cmp("compare.style.fontSize", "f4", "a4", { level: "warn", node: ".order-filter button.acme-btn-primary", file: "src/pages/order/OrderFilter.vue", line: 48, expected: "14", actual: "13", delta: 1 }),
    cmp("compare.relation.gap", "f1", "a1", { level: "error", node: ".order-filter-v2", file: "src/pages/order/OrderFilter.vue", line: 31, expected: "12", actual: "8", delta: 4, fix: "间距用 `space.12`" }),
    cmp("compare.relation.align", "f1", "a1", { level: "warn", node: ".order-filter-v2", file: "src/pages/order/OrderFilter.vue", line: 31, expected: "center", actual: "flex-start" }),
    cmp("compare.size.width", "f2", "a2", { level: "warn", node: ".order-filter input.acme-input", expected: "360（固定）", actual: "320（固定）", delta: 40 }),
    cmp("compare.component.extra", "", "a20", { level: "design", node: ".order-filter .picked-count", file: "src/pages/order/OrderFilter.vue", line: 55, expected: "基准里没有", actual: "已选 3 项" }),
  ];
  const compareCheck = await recordCheck(app, {
    spaceId: o.space, runId: promote.id, workId: promote.id, kind: "compare", target: `proto:${protoId}#scene=default@code`, scene: "default", spec: "shop-web",
    probeId: actualId, baseline: `proto:${protoId}:3:default`, baselineProbeId: confirmedProbes.default, findings, outcome: "errors",
    summary: { nodes: 6, note: "对照：4 个错误、3 个提醒、1 处规范要改；用了存下的 1 对对应关系" }, by: "host",
  });
  const emptyActual = saveProbe(app, promote.id, filterProbe("/pv/pvdemo3/orders?__mock=preset:empty", "empty", false), o.space);
  await recordCheck(app, {
    spaceId: o.space, runId: promote.id, workId: promote.id, kind: "compare", target: `proto:${protoId}#scene=empty@code`, scene: "empty", spec: "shop-web",
    probeId: emptyActual, baseline: `proto:${protoId}:3:empty`, baselineProbeId: confirmedProbes.empty, findings: [], outcome: "clean", summary: { nodes: 6, note: "按两边相同的选择器自动配了 5 对节点" }, by: "host",
  });
  // A source check of the promotion's task that was let through after being held up three times.
  await recordCheck(app, { spaceId: o.space, runId: promote.id, workId: promote.id, taskSeq: 1, kind: "source", target: `task:${promote.id}:T1`, spec: "shop-web", outcome: "released",
    findings: [{ id: "src:9", rule: "spacing-scale", layer: "source", level: "error", file: "src/pages/order/OrderFilter.vue", line: 31, expected: "0 4 8 12 16 24 32 48 中的一档", actual: "10px", fix: "换成 8 或 12", status: "open" }], summary: { files: 1 }, by: "host" });

  // Two standalone pages: one still on its first version, one confirmed.
  const pageProto = (id: string, title: string, status: string, version: number, confirmed: number | null, startedMin: number, confirmedMin: number | null) =>
    run(app.db, `insert into uidesign_protos(id,space_id,repo_space_id,title,request,created_by,conversation_id,item_id,brief_id,designer,carrier,branch,base,status,version,confirmed_version,preview_id,holder_run_id,run_id,session_id,handoff,created_at,updated_at,stage,stages,promote,promote_run_id)
      values(?,?,?,?,?,?,null,null,null,?,'page',?,null,?,?,?,null,null,null,null,null,?,?,?,?,null,null)`,
      id, o.space, o.space, title, title, "owner", o.designer, `proto/${id}`, status, version, confirmed, ago(startedMin), ago(confirmedMin ?? startedMin),
      confirmed ? "confirmed" : null, confirmed ? JSON.stringify([{ stage: "confirmed", by: o.designer, via: "person", at: ago(confirmedMin!), version: confirmed }]) : null);
  await pageProto("udp_demo_coupon", "优惠券领取页", "drafting", 1, null, 60 * 6, null);
  await pageProto("udp_demo_progress", "售后进度页", "confirmed", 2, 2, 60 * 52, 60 * 45);

  // A style-only delegation started from the refund check: on a new fix/ branch, done, its findings checked again.
  const fixed = [
    ...await all<{ id: string }>(app.db, "select id from uidesign_findings where space_id = ? and file = ? and line = ?", o.space, "src/pages/refund/RefundDialog.vue", 142),
    ...await all<{ id: string }>(app.db, "select id from uidesign_findings where space_id = ? and file = ? and line = ?", o.space, "src/pages/refund/RefundAmountBar.vue", 31),
  ].map((r) => r.id);
  const fix = await createRun(app, {
    userId: "owner", kind: "code", spaceId: o.space, title: "只改样式：退款弹窗的间距和金额条底色",
    input: {
      task: "只改样式：把退款弹窗里不在档位的间距和金额条的颜色换成规范的 token。", repos: [o.space], fromBranches: { [o.space]: "fix/refund-dialog-k7m2q9" },
      taskMode: false, preCheck: false, design: "never",
      uidesignFix: { repo: o.space, from: "feat/refund-dialog", branch: "fix/refund-dialog-k7m2q9", paths: ["src/pages/**", "src/blocks/**", "src/styles/**"], findings: fixed, by: "owner" },
    },
  });
  await run(app.db, "update runs set status = 'done', finished_at = ? where id = ?", ago(30), fix.id);
  await setRunOutput(app, fix.id, { worktrees: [{ space: o.space, branch: "fix/refund-dialog-k7m2q9" }], fixStrikes: 0, fixSettled: ago(30), fixRecheck: { fixed, still: [], unchecked: [] } });
  for (const id of fixed) await run(app.db, "update uidesign_findings set status = 'fixed', note = ?, status_by = 'host', status_at = ?, updated_at = ? where id = ?", `只改样式的交办 ${fix.id} 改完后重查，没再出现`, ago(30), ago(30), id);
  void mainProto;
  return { migratedProtoId: protoId, compareCheckId: compareCheck.id, fixRunId: fix.id };
}

/**
 * A scene of the refund dialog as a picture, drawn here from flat blocks (no text): the dimmed order page,
 * the dialog with its amount bar, the lines to tick and the two buttons. `first`: the first version, where
 * the bar sat tight against the table.
 */
function sceneShot(scene: string, first: boolean): Buffer {
  const w = 960, h = 600, px = Buffer.alloc((w * 4 + 1) * h);
  const fill = (x0: number, y0: number, x1: number, y1: number, [r, g, b]: number[]) => {
    for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) { const o = y * (w * 4 + 1) + 1 + x * 4; px[o] = r; px[o + 1] = g; px[o + 2] = b; px[o + 3] = 255; }
  };
  const box = (x0: number, y0: number, x1: number, y1: number, line: number[], inside: number[]) => { fill(x0, y0, x1, y1, line); fill(x0 + 1, y0 + 1, x1 - 1, y1 - 1, inside); };
  const ink = [31, 35, 40], soft = [145, 152, 161], line = [216, 222, 228], primary = [26, 95, 214];
  // The order page behind the scrim.
  fill(0, 0, w, h, [138, 139, 142]);
  fill(0, 0, w, 44, [22, 24, 28]);
  fill(0, 44, 168, h, [126, 127, 130]);
  for (let i = 0; i < 9; i++) fill(24, 72 + i * 36, 120 - (i * 23) % 40, 84 + i * 36, [108, 110, 114]);
  for (let i = 0; i < 6; i++) fill(200, 76 + i * 84, 920, 140 + i * 84, [148, 149, 152]);
  // The dialog.
  const x0 = 220, x1 = 740, y0 = 64, y1 = 536;
  fill(x0, y0, x1, y1, [255, 255, 255]);
  fill(x0 + 24, y0 + 24, x0 + 152, y0 + 40, ink);
  fill(x1 - 40, y0 + 24, x1 - 24, y0 + 40, soft);
  const barTop = y0 + 64, barBottom = barTop + 52;
  fill(x0 + 24, barTop, x1 - 24, barBottom, first ? [255, 243, 224] : [255, 244, 229]);
  fill(x0 + 40, barTop + 12, x0 + 128, barTop + 22, [138, 90, 0]);
  fill(x0 + 40, barTop + 30, x0 + 232, barTop + 40, [176, 132, 46]);
  fill(x1 - 136, barTop + 16, x1 - 40, barTop + 36, ink);
  let y = barBottom + (first ? 8 : 24);
  if (scene === "over-limit") { fill(x0 + 24, barBottom + 6, x0 + 268, barBottom + 16, [209, 36, 47]); y = barBottom + 28; }
  fill(x0 + 24, y, x1 - 24, y + 32, [246, 248, 250]);
  for (const [a, b] of [[64, 120], [300, 344], [400, 448]]) fill(x0 + a, y + 11, x0 + b, y + 21, soft);
  y += 32;
  for (let i = 0; i < 4; i++) {
    const off = scene === "partial" && i >= 2, on = !off && (scene === "over-limit" || i < 2);
    fill(x0 + 24, y + 43, x1 - 24, y + 44, line);
    if (on) fill(x0 + 36, y + 14, x0 + 52, y + 30, primary); else box(x0 + 36, y + 14, x0 + 52, y + 30, off ? line : soft, off ? [246, 248, 250] : [255, 255, 255]);
    fill(x0 + 64, y + 16, x0 + 200 + (i * 37) % 70, y + 28, off ? line : ink);
    fill(x0 + 300, y + 16, x0 + 332, y + 28, off ? line : soft);
    fill(x0 + 400, y + 16, x0 + 456, y + 28, off ? line : ink);
    y += 44;
  }
  // The foot: 取消 and the primary button (not clickable when the amount is over the limit).
  fill(x0, y1 - 64, x1, y1 - 63, line);
  box(x1 - 208, y1 - 48, x1 - 128, y1 - 16, line, [255, 255, 255]);
  fill(x1 - 184, y1 - 37, x1 - 152, y1 - 27, ink);
  fill(x1 - 116, y1 - 48, x1 - 24, y1 - 16, scene === "over-limit" ? [168, 193, 238] : primary);
  fill(x1 - 96, y1 - 37, x1 - 44, y1 - 27, [255, 255, 255]);
  const chunk = (type: string, data: Buffer) => { const b = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(b) >>> 0); return Buffer.concat([len, b, crc]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(px)), chunk("IEND", Buffer.alloc(0))]);
}

/** The refund prototype's scenes get their screenshots (kept as artifacts of the version's run, as a real version's are). */
export async function seedUiDesignShots(app: App, protoId: string) {
  const { attachBytes } = await import("../src/kernel/agent/run/artifacts.ts");
  for (const v of await all<{ id: string; seq: number; run_id: string; scenes: string }>(app.db, "select id, seq, run_id, scenes from uidesign_proto_versions where proto_id = ? order by seq", protoId)) {
    const scenes = JSON.parse(v.scenes) as { name: string; title?: string; opened: boolean; shot: { id: string; url: string } | null }[];
    for (const s of scenes) {
      if (!s.opened) continue;
      const art = await attachBytes(app, v.run_id, sceneShot(s.name, v.seq === 1), `${protoId}-v${v.seq}-${s.name}.png`, { source: "check", by: "host", caption: `第 ${v.seq} 版 · ${s.title ?? s.name}` });
      s.shot = { id: art.id, url: art.url };
    }
    await run(app.db, "update uidesign_proto_versions set scenes = ? where id = ?", JSON.stringify(scenes), v.id);
  }
}
