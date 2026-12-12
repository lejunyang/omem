import { describe, expect, test } from "vitest";
import { loginPendingView } from "./login-pending";

const base = { method: "POST", host: "shop.example.test", askId: "ask1", runId: "run1", rule: null };

describe("「操作」页里登录态的待批卡片", () => {
  test("助手提议一份设定：站点、键名、探针、理由各一行，档案 id 换成名字", () => {
    const body = JSON.stringify({
      档案: "p1",
      站点: "https://shop.example.test/*",
      "Cookie 键": "sid、variant",
      本地存储键: "token",
      会话存储键: "这一类不存",
      身份探针: "https://shop.example.test/api/me 的 $.data.name",
      理由: "登录后这几项变了"
    });
    const view = loginPendingView({ ...base, path: "/login-state/propose", rule: "登录态设定", body, reason: "登录后这几项变了" }, { p1: "测试账号 A" });
    expect(view).toMatchObject({ kind: "propose", title: "助手提议一份登录态设定", approveText: "存成这份设定" });
    expect(view!.rows.map((row) => [row.label, row.value])).toEqual([
      ["档案", "测试账号 A"],
      ["站点", "https://shop.example.test/*"],
      ["Cookie", "sid、variant"],
      ["本地存储", "token"],
      ["会话存储", "这一类不存"],
      ["认账号", "https://shop.example.test/api/me 的 $.data.name"],
      ["助手的理由", "登录后这几项变了"]
    ]);
    // omem 固定的“登录态设定”不当成本人写的规则显示
    expect(view!.reason).not.toContain("规则");
  });

  test("没给档案名的提议是新建一份", () => {
    const view = loginPendingView({ ...base, path: "/login-state/propose", body: JSON.stringify({ 档案: "", 站点: "https://shop.example.test/*" }) });
    expect(view!.rows[0]).toEqual({ label: "档案", value: "新建一份" });
  });

  test("切换：标题用动作，档案换成名字；没规则时说明为什么要批准，有规则时写规则名", () => {
    const body = JSON.stringify({ 动作: "切到登录态档案", 档案: "p1", 站点: "https://shop.example.test" });
    const view = loginPendingView({ ...base, path: "/login-state/apply", rule: "未配置放行规则", body }, { p1: "测试账号 A" });
    expect(view).toMatchObject({ kind: "switch", title: "切到登录态档案", approveText: "批准" });
    expect(view!.rows).toEqual([
      { label: "档案", value: "测试账号 A" },
      { label: "站点", value: "https://shop.example.test", mono: true }
    ]);
    expect(view!.reason).toContain("你不在场");
    expect(loginPendingView({ ...base, path: "/login-state/apply", rule: "登录态在场也要问", body })!.reason).toBe("规则「登录态在场也要问」");
  });

  test("body 解析不了时照样有标题和站点；不是登录态的返回 null", () => {
    expect(loginPendingView({ ...base, path: "/login-state/capture", body: "[已遮盖" })).toMatchObject({
      title: "把现在的登录存成一份",
      rows: [{ label: "档案", value: "当前在用的" }, { label: "站点", value: "shop.example.test", mono: true }]
    });
    expect(loginPendingView({ ...base, path: "/api/orders" })).toBeNull();
    expect(loginPendingView({ ...base, path: "/login-state/other" })).toBeNull();
  });
});
