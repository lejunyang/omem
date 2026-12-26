import { expect, it } from "vitest";
import { blankStored, chatBody, Passages, REMOVED } from "../../../src/context/erasure/passages.ts";

const said = "暗号定成紫檀海豹九号，先别告诉别人，周五之前我把那份名单发给你";
const p = Passages.of([said, "明早八点出发", "合同在 https://tenant.larkoffice.com/docx/abcdefgh 里，见 [原话](src:s0mxzko8oi48ae1f7b4f#L1)"]);

it("聊天的一行只留说的话", () => {
  expect(chatBody("[2026-12-01 02:00 · 话题 omt_1] 小王（机器人） ↩ 回复 小林「早上好: 吃了吗」: 吃过了 → src:s1 (om_x)")).toBe("吃过了");
  expect(chatBody("L3: [2026-12-01 02:00] 小王: 明早八点出发 (om_y)")).toBe("明早八点出发");
});

it("抄到别处的整段认得出来，空格、引号和 Markdown 标记不影响", () => {
  expect(p.scrub("他说：**暗号定成 紫檀海豹九号，先别告诉别人，周五之前**，别的没说", false)).toBe(`他说：**${REMOVED}**，别的没说`);
  expect(p.scrub("先别告诉别人这件事", false)).toBeNull();
  // Text known to come from it: a short stretch, and a line that is a whole short message.
  expect(p.scrub("记下：紫檀海豹九号，先别告诉别人", true)).toBe(`记下：${REMOVED}`);
  expect(p.scrub("[2026-12-01 02:00] 小王: 明早八点出发 (om_y)", true)).toBe(`[2026-12-01 02:00] 小王: ${REMOVED} (om_y)`);
  expect(p.scrub("记下：紫檀海豹九号，先别告诉别人", false)).toBeNull();
});

it("网址、编号和时间哪里都长一个样，不算", () => {
  for (const text of ["见 https://tenant.larkoffice.com/docx/abcdefgh", "[别的](src:s0mxzko8oi99999999ff#L1)", "2026-12-01 02:00 2026-12-01T02:00:00.000Z"]) expect(p.scrub(text, true), text).toBeNull();
});

it("存下来的 JSON 里逐个字段去掉，套在字符串里的 JSON 也进去", async () => {
  const stored = JSON.stringify({ name: "read_source", output: JSON.stringify({ lines: [said] }), n: 3 });
  expect(JSON.parse((await p.scrubStored(stored, false))!)).toEqual({ name: "read_source", output: JSON.stringify({ lines: [REMOVED] }), n: 3 });
  expect(await p.scrubStored(JSON.stringify({ output: "别的事" }), true)).toBeNull();
  expect(JSON.parse(blankStored(JSON.stringify({ name: "remember", status: "completed", input: { content: "暗号" }, sourceIds: ["s1"] })))).toEqual({ name: "remember", status: "completed", input: { content: REMOVED }, sourceIds: ["s1"] });
});

it("指纹存下来再读回来一样，里面没有原文", () => {
  const kept = p.encode(), back = Passages.decode(kept);
  expect(kept).not.toContain("暗号");
  expect(back.scrub(`转发：${said}`, false)).toBe(`转发：${REMOVED}`);
  expect(Passages.decode(null).scrub(said, true)).toBeNull();
});
