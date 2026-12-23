import { describe, expect, it } from "vitest";
import { checkVerdicts } from "../../../../src/kernel/modules/plugins/catalog/materials.ts";
import { cover } from "../../../../src/kernel/identity/capture/screen.ts";
import { findSecrets, SECRET_TAGS } from "../../../../src/kernel/identity/capture/secrets.ts";
import type { ChannelEvent } from "../../../../src/kernel/channels/events.ts";
import { evaluate, eventReader } from "../../../../src/loops/rules/conditions.ts";
import { readLine, withoutQuote, writeLine } from "../../../../src/context/sources/filter/lines.ts";

const batch = { moment: "collect" as const, kind: "chat" as const, from: "lark", team: false, title: "群", items: [{ id: "a", text: "0123456789" }, { id: "b", text: "短" }] };
const can = ["redact", "tags", "skip"] as const;
const ok = { id: "b" };

describe("插件返回的结果", () => {
  it("位置按先后排好，宿主打码", () => {
    const [a] = checkVerdicts(batch, can, [{ id: "a", redact: [{ start: 5, end: 7, label: "薪资" }, { start: 0, end: 2, label: "姓名" }] }, ok]);
    expect(cover("0123456789", a.redact!)).toBe("［已隐去：姓名］234［已隐去：薪资］789");
  });
  it.each([
    ["越界", [{ id: "a", redact: [{ start: 8, end: 11, label: "x" }] }, ok]],
    ["头尾颠倒", [{ id: "a", redact: [{ start: 5, end: 5, label: "x" }] }, ok]],
    ["重叠", [{ id: "a", redact: [{ start: 0, end: 5, label: "x" }, { start: 4, end: 6, label: "y" }] }, ok]],
    ["少一条", [{ id: "a" }]],
    ["多一条", [{ id: "a" }, ok, { id: "c" }]],
    ["同一条给两次", [{ id: "a" }, { id: "a" }]],
    ["没声明能改写", [{ id: "a", text: "别的" }, ok]],
    ["没声明能改范围", [{ id: "a", scope: "private" }, ok]],
    ["不是数组", { a: 1 }],
  ])("%s：这一批都不算", (_name, raw) => { expect(() => checkVerdicts(batch, can, raw)).toThrow(); });
});

describe("账号密码", () => {
  const none = { domains: [] as string[], words: [] as string[], sources: [] as string[] };
  const found = (text: string, except = none) => findSecrets(text, except).map((s) => [text.slice(s.start, s.end), s.tag]);
  it("认得出密码、令牌、私钥，只圈值", () => {
    expect(found("登录 ops，密码：Tr0ub4dor&3，别外传")).toEqual([["Tr0ub4dor&3", SECRET_TAGS.secret]]);
    expect(found("key AKIAIOSFODNN7EXAMPLE 用完删")).toEqual([["AKIAIOSFODNN7EXAMPLE", SECRET_TAGS.secret]]);
    expect(found("api_key = abcdEFGH1234567890")).toEqual([["abcdEFGH1234567890", SECRET_TAGS.secret]]);
    expect(found("-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n后面")).toEqual([["-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----", SECRET_TAGS.secret]]);
  });
  it("说到密码但没给出来的不算", () => {
    expect(found("密码是什么时候改的？忘记密码走工单。token 过期了")).toEqual([]);
  });
  it("证件号和银行卡号要过校验位", () => {
    expect(found("证件号 11010519491231002X 和 110105194912310021")).toEqual([["11010519491231002X", SECRET_TAGS.id]]);
    expect(found("卡号 4111 1111 1111 1111，订单号 4111111111111112")).toEqual([["4111 1111 1111 1111", SECRET_TAGS.card]]);
  });
  it("写着“测试账号”的段落、给的域名不看，别的段落照看", () => {
    const text = "测试账号\n用户 demo 密码：demo1234\n\n正式环境密码：Pr0d-9988\n\nhttps://sandbox.example.com 密码：box-7766";
    expect(found(text, { ...none, words: ["测试账号"], domains: ["sandbox.example.com"] })).toEqual([["Pr0d-9988", SECRET_TAGS.secret]]);
  });
});

describe("聊天的一行", () => {
  const plain = "[2026-12-23 02:10 · 话题 omt_1] 小王（本人）: 第一行 ⏎ 第二行: 带冒号 → src:s_1 (om_1)";
  const reply = "[2026-12-23 02:11] 小林 ↩ 回复 小王「月薪 30000: 真的」: 好 (om_2)";
  it("拆开再写回是原样", () => {
    expect(readLine(plain)).toMatchObject({ body: "第一行\n第二行: 带冒号", refs: " → src:s_1", id: "om_1", sender: "小王", at: "2026-12-23 02:10" });
    expect(readLine(reply)).toMatchObject({ body: " ↩ 回复 小王「月薪 30000: 真的」: 好", id: "om_2", sender: "小林" });
    for (const line of [plain, reply, "没有格式的一行"]) { const l = readLine(line); expect(writeLine(l, l.body)).toBe(line); }
    expect(withoutQuote(readLine(reply).body)).toBe("好");
  });
  it("整句换掉时名字后面还有冒号", () => {
    expect(writeLine(readLine(reply), "［这条没有共享］", "")).toBe("[2026-12-23 02:11] 小林: ［这条没有共享］ (om_2)");
  });
});

it("规则能按消息上的标签判断；没有标签的不成立，“不是”成立", async () => {
  const event = (labels?: string[]): ChannelEvent => ({ key: "k", kind: "message", via: "bot", at: "2026-12-23T02:00:00.000Z", message: { id: "om_1", text: "密码见附件", type: "text", mentionsOwner: false, mentionsBot: false, ...(labels ? { labels } : {}) } });
  const has = { field: "message.labels" as const, op: "in" as const, value: ["含账号或密钥"] };
  expect(await Promise.all([event(["含账号或密钥", "提到薪资"]), event(["提到薪资"]), event()].map((e) => evaluate(has, eventReader(e))))).toEqual([true, false, false]);
  expect(await evaluate({ not: has }, eventReader(event()))).toBe(true);
});
