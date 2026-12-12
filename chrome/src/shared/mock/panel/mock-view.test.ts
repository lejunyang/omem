import { describe, expect, test } from "vitest";
import type { MockContent } from "../mock-set";
import type { MockSnapshot } from "../mock-sync-types";
import { emptyChoices } from "../mock-session";
import {
  countDraftChanges,
  exportFileName,
  flowChain,
  flowStateLabel,
  groupInterfaces,
  mockLoginProfiles,
  interfaceFromRequest,
  issueTarget,
  lineDiff,
  mergeSampledScene,
  nextId,
  patchPreview,
  proposalCards,
  reasonLabel,
  rebaseDraft,
  sceneState,
  scenesUsingVariant,
  snapshotFromImport,
  variantKind,
  variantTag
} from "./mock-view";

const content: MockContent = {
  interfaces: [
    { id: "list", label: "退款列表", match: { method: "GET", path: "/api/refunds" }, variants: [
      { id: "real", label: "真实", passthrough: true },
      { id: "many", label: "多条", body: { total: 2 } },
      { id: "fail", label: "超时", fail: true }
    ] },
    { id: "me", label: "我", match: { method: "GET", path: "/api/me" }, variants: [{ id: "agent", label: "代理商", body: {} }] },
    { id: "gql", label: "时间线", match: { method: "POST", path: "/graphql", operationName: "Timeline" }, variants: [] }
  ],
  dimensions: [{ id: "role", label: "账号类型", values: [{ id: "agent", label: "代理商", variants: { me: "agent" } }] }],
  switches: [{ id: "slow", label: "列表超时", variants: { list: "fail" } }],
  flows: [{ id: "apply", label: "退款申请", initial: "draft", states: [
    { id: "done" },
    { id: "submitted", on: [{ interface: "list", variant: "many", goto: "done" }] },
    { id: "draft", on: [{ interface: "list", variant: "many", goto: "submitted" }] },
    { id: "lost" }
  ] }],
  scenes: [{ id: "s1", label: "代理商多条", dimensions: { role: "agent" }, switches: ["slow"] }]
};
const snap = (c: MockContent = content): MockSnapshot => ({ name: "退款改造", sites: [{ host: "shop.example.test" }], repo: null, content: structuredClone(c) });

describe("变体和原因", () => {
  test("变体分四种，右边的小格", () => {
    expect(content.interfaces[0].variants.map(variantKind)).toEqual(["patch", "fixed", "fail"]);
    expect(variantTag({ id: "a", label: "a", patch: {} })).toBe("补丁");
    expect(variantTag({ id: "a", label: "a", passthrough: true })).toBe("真实");
    expect(variantTag({ id: "a", label: "a", status: 500, body: {} })).toBe("500");
    expect(variantTag({ id: "a", label: "a", script: "return response" })).toBe("脚本");
  });
  test("命中原因写成中文", () => {
    expect(reasonLabel({ kind: "dimension", id: "role", value: "agent" }, content)).toBe("维度 账号类型：代理商");
    expect(reasonLabel({ kind: "switch", id: "slow" }, content)).toBe("开关 列表超时");
    expect(reasonLabel({ kind: "override" })).toBe("临时覆盖");
    expect(reasonLabel({ kind: "default" })).toBe("默认");
  });
});

describe("分组、流程、场景", () => {
  test("按路径前两段分组，其他放最后", () => {
    expect(groupInterfaces(content.interfaces).map((g) => [g.group, g.items.map((i) => i.id)])).toEqual([
      ["/api/refunds", ["list"]],
      ["/api/me", ["me"]],
      ["其他", ["gql"]]
    ]);
  });
  test("流程从 initial 顺着 goto 排，走不到的接在后面", () => {
    expect(flowChain(content.flows[0])).toEqual(["draft", "submitted", "done", "lost"]);
  });
  test("手动改了开关算已改动", () => {
    const choice = { scene: "s1", dimensions: { role: "agent" }, switches: { slow: true }, flows: {}, overrides: {} };
    expect(sceneState(content, choice).changed).toBe(false);
    expect(sceneState(content, { ...choice, switches: { slow: false } }).changed).toBe(true);
    expect(sceneState(content, { ...choice, dimensions: {} }).changed).toBe(true);
  });
  test("用到变体的场景数", () => {
    expect(scenesUsingVariant(content, "list", "fail")).toBe(1);
    expect(scenesUsingVariant(content, "me", "agent")).toBe(1);
    expect(scenesUsingVariant(content, "list", "many")).toBe(0);
  });
});

describe("差异", () => {
  test("逐行差异保留没变的行", () => {
    expect(lineDiff("a\nb\nc", "a\nx\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "x" },
      { kind: "same", text: "c" }
    ]);
    expect(lineDiff("", "a")).toEqual([{ kind: "add", text: "a" }]);
  });
  test("补丁预览：套上以后的差异；真实正文不是 JSON 时说明", () => {
    const preview = patchPreview('{"total":2,"list":[1]}', { total: 3 });
    expect(preview.lines.filter((line) => line.kind !== "same").map((line) => line.text.trim())).toEqual(['"total": 2,', '"total": 3,']);
    expect(patchPreview("<html>", { a: 1 }).error).toMatch(/不是 JSON/);
  });
  test("提议画成改动卡：变体比响应体，带依据", () => {
    const cards = proposalCards(content, { changes: [
      { kind: "variant", interface: "list", reason: "要一条失败", from: { kind: "code", ref: "src:refund-api#L12-L40" }, value: { id: "one-fail", label: "含一条失败", body: { total: 3 } } }
    ] });
    expect(cards[0].title).toBe("给「退款列表」加一个变体");
    expect(cards[0].evidence).toBe("依据代码 第 12–40 行");
    expect(cards[0].head).toBe("GET /api/refunds · 含一条失败");
    expect(cards[0].lines.every((line) => line.kind === "add")).toBe(true);
  });
});

describe("草稿", () => {
  test("改了几处", () => {
    const draft = snap();
    expect(countDraftChanges(snap(), draft)).toBe(0);
    draft.content.interfaces[0].variants[1].body = { total: 9 };
    draft.content.interfaces[0].variants.push({ id: "x", label: "x", body: 1 });
    draft.content.scenes = [];
    draft.name = "新名字";
    expect(countDraftChanges(snap(), draft)).toBe(3);
    expect(countDraftChanges(null, draft)).toBe(1);
  });
  test("在新版本上重新套：本人改的项搬过去，别人的改动留着，同一项列出", () => {
    const base = snap();
    const mine = snap();
    mine.content.interfaces[1].label = "我（本人改）";
    mine.content.scenes.push({ id: "s2", label: "新场景" });
    mine.content.switches = [];
    const current = snap();
    current.content.interfaces[0].label = "退款列表（别人改）";
    current.content.interfaces[1].label = "我（别人改）";
    const { draft, clashes } = rebaseDraft(base, mine, current);
    expect(draft.content.interfaces.map((i) => i.label)).toEqual(["退款列表（别人改）", "我（本人改）", "时间线"]);
    expect(draft.content.scenes.map((s) => s.id)).toEqual(["s1", "s2"]);
    expect(draft.content.switches).toEqual([]);
    expect(clashes).toEqual(["我（本人改）"]);
  });
  test("校验位置写成人话", () => {
    expect(issueTarget(content, ["interfaces", 0, "variants", 1, "body"])).toBe("接口「退款列表」的变体「多条」 · body");
    expect(issueTarget(content, ["scenes", 0])).toBe("场景「代理商多条」");
    expect(issueTarget(content, ["name"])).toBe("name");
  });
  test("新 id 不重复", () => {
    expect(nextId([{ id: "api-1" }, { id: "api-3" }], "api")).toBe("api-2");
  });
});

describe("采样并进已有的集", () => {
  test("对得上的接口加变体，对不上的整条加，场景用本人起的名字", () => {
    const sampled: MockContent = {
      interfaces: [
        { id: "api-1", label: "GET /api/refunds", match: { method: "GET", path: "/api/refunds" }, variants: [{ id: "real", label: "真实", body: [] }] },
        { id: "api-2", label: "GET /api/new", match: { method: "GET", path: "/api/new" }, variants: [{ id: "real", label: "真实", body: 1 }] }
      ],
      dimensions: [],
      flows: [],
      switches: [{ id: "sampled", label: "采样响应", variants: { "api-1": "real", "api-2": "real" } }],
      scenes: [{ id: "sample", label: "采样场景", switches: ["sampled"], entryUrl: "https://shop.example.test/admin" }]
    };
    const { content: merged, sceneId } = mergeSampledScene(content, sampled, "今天的列表");
    expect(merged.interfaces[0].variants.map((v) => v.id)).toEqual(["real", "many", "fail", "real-1"]);
    expect(merged.interfaces.at(-1)?.id).toBe("api-2");
    expect(merged.switches.at(-1)).toMatchObject({ id: "sampled-1", variants: { list: "real-1", "api-2": "real" } });
    expect(merged.scenes.find((s) => s.id === sceneId)).toMatchObject({ label: "今天的列表", switches: ["sampled-1"], entryUrl: "https://shop.example.test/admin" });
    expect(content.interfaces[0].variants).toHaveLength(3);
  });
});

describe("从请求建接口、导入导出", () => {
  test("路径里的 id 换成 :id，带上真实响应", () => {
    const api = interfaceFromRequest({ method: "get", url: "https://shop.example.test/api/refunds/88131?x=1", status: 200, mimeType: "application/json", body: '{"id":1}', at: 0 }, [{ id: "api-1" }]);
    expect(api).toMatchObject({ id: "api-2", label: "GET /api/refunds/:id", match: { method: "GET", path: "/api/refunds/:id", host: "shop.example.test" } });
    expect(api.variants[0]).toMatchObject({ id: "real", status: 200, body: { id: 1 }, headers: { "content-type": "application/json" } });
    expect(interfaceFromRequest({ method: "GET", url: "https://a.test/x/y", status: 0 }, []).variants[0].passthrough).toBe(true);
  });
  test("导入要有名字、站点和内容", () => {
    expect(() => snapshotFromImport({ name: "a" })).toThrow(/站点/);
    expect(snapshotFromImport({ ...snap(), id: "ms1", revision: 4 })).toEqual(snap());
    expect(exportFileName("退款 改造/v2")).toBe("退款-改造-v2.mock.json");
  });
});

describe("流程状态的名字和登录态档案", () => {
  const content: MockContent = {
    interfaces: [{ id: "api", label: "详情", match: { method: "GET", path: "/items" }, variants: [{ id: "a", label: "A" }] }],
    dimensions: [{ id: "role", label: "账号类型", values: [
      { id: "seller", label: "商家", variants: {}, loginProfile: "测试账号 A" },
      { id: "agent", label: "代理商", variants: {}, loginProfile: "测试账号 B" }
    ] }],
    switches: [],
    flows: [{ id: "submit", label: "提交", initial: "draft", states: [{ id: "draft", label: "草稿" }, { id: "review" }] }],
    scenes: [{ id: "s", label: "代理商看列表", dimensions: { role: "agent" }, loginProfile: "测试账号 B" }]
  };

  test("状态有名字写名字，没有写 id；命中原因里也一样", () => {
    expect(flowStateLabel(content.flows[0], "draft")).toBe("草稿");
    expect(flowStateLabel(content.flows[0], "review")).toBe("review");
    expect(reasonLabel({ kind: "flow", id: "submit", value: "draft" }, content)).toBe("流程 提交：草稿");
  });

  test("场景和选中的维度取值要用的登录态，同名只列一次", () => {
    expect(mockLoginProfiles(content, { ...emptyChoices(), scene: "s", dimensions: { role: "agent" } })).toEqual([{ name: "测试账号 B", from: "场景「代理商看列表」" }]);
    expect(mockLoginProfiles(content, { ...emptyChoices(), dimensions: { role: "seller" } })).toEqual([{ name: "测试账号 A", from: "账号类型「商家」" }]);
    expect(mockLoginProfiles(content, emptyChoices())).toEqual([]);
  });
});
