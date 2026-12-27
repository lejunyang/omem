import { expect, it } from "vitest";
import { INLINE_REF, inlinePrefix } from "../../../../src/context/sources/links/inline.ts";

it("在核对权限前裁剪片段，跨边界的规范引用整段留到片段外", () => {
  const before = "先看 [公开](src:abcdef#L1)，再查 ";
  for (const link of ["[原始记录](src:abc123#L5-L8)", "[细节](mem:memory42)", "msg:om_example", "src:example#L7-10"]) {
    const text = before + link + "。";
    expect([...text.matchAll(INLINE_REF)].map(m => m[0])).toEqual(["[公开](src:abcdef#L1)", link]);
    for (let i = 1; i < link.length; i++) {
      const max = before.length + i;
      expect(inlinePrefix(text, max, true)).toBe(before);
      expect(inlinePrefix(text, max, false)).toBe(text.slice(0, max));
    }
    expect(inlinePrefix(text, before.length + link.length, true)).toBe(before + link);
    expect(inlinePrefix(text, text.length, true)).toBe(text);
  }
});

it("普通括号、网址与代码里的同名字段仍按字数截取", () => {
  for (const text of ["[普通括号] 后面的文字", "[网页](https://example.org)", "path/src:example", "obj.msg:example", "[未结束的说明"])
    for (let i = 0; i <= text.length; i++) expect(inlinePrefix(text, i, true)).toBe(text.slice(0, i));
});
