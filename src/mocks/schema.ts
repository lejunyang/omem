import { z } from "zod";
import { hostName } from "./host-name.ts";

const bodyLimit = 256 * 1024;
const contentLimit = 2 * 1024 * 1024;
const id = z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const label = z.string().min(1).max(200);
const path = z.string().max(2048).regex(/^\/(?!\/)[^\\\s\x00-\x1f\x7f]*$/);
const httpUrl = z.string().max(2048).regex(/^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^/\\\s\x00-\x1f\x7f?#]+[^\\\s\x00-\x1f\x7f]*$/)
  .refine(value => URL.canParse(value), "无效的 HTTP(S) 地址");
const jsonPath = z.string().max(500).regex(/^\$(?:\.[\w-]+|\[\d+\])*$/);
const lineRef = /^src:[A-Za-z0-9_-]+#L([1-9]\d{0,8})-L([1-9]\d{0,8})$/;
const codeRef = z.string().max(256).regex(lineRef).refine(ref => {
  const lines = lineRef.exec(ref);
  return !lines || Number(lines[1]) <= Number(lines[2]);
}, "引用的结束行须大于或等于起始行");

export const mockFromSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("sample"), at: z.iso.datetime({ offset: true }), pageUrl: httpUrl }),
  z.strictObject({ kind: z.literal("code"), ref: codeRef }),
  z.strictObject({ kind: z.literal("repo-mock"), repo: z.string().min(1).max(300), path: z.string().min(1).max(2048), commit: z.string().min(1).max(128) }),
  z.strictObject({ kind: z.literal("manual") }),
]);

const named = { id, label };
const sourced = { ...named, from: mockFromSchema.optional() };
const json = z.json();
const body = json.refine(value => (typeof value === "string" ? value : JSON.stringify(value)).length <= bodyLimit,
  "单个响应体或补丁最多 256K 字符").describe("最多 256K 字符；字符串按原文、其他 JSON 值按紧凑 JSON 计。");
const fields = z.record(z.string().min(1).max(256), z.string().max(8192));
const match = z.strictObject({
  method: z.string().max(32).regex(/^[A-Z][A-Z0-9-]*$/),
  path,
  host: hostName.optional().describe("精确主机名，不含协议、端口或路径"),
  query: fields.optional(),
  body: z.array(z.strictObject({ jsonPath, equals: json })).max(64).optional(),
  operationName: z.string().max(256).regex(/^[_A-Za-z][_0-9A-Za-z]*$/).optional(),
});
const variant = z.strictObject({
  ...sourced,
  status: z.number().int().min(100).max(599).optional(),
  headers: fields.optional(),
  body: body.optional(),
  patch: body.optional(),
  passthrough: z.boolean().optional(),
  delayMs: z.number().int().min(0).max(600_000).optional(),
  fail: z.boolean().optional(),
  script: z.string().min(1).max(65_536).optional(),
}).superRefine((value, ctx) => {
  // 延迟可以叠加；替换、修改真实响应、断网和脚本各有自己的响应来源。
  const modes: string[] = [];
  if (value.body !== undefined) modes.push("body");
  if (value.patch !== undefined) modes.push("patch");
  if (value.fail) modes.push("fail");
  if (value.script !== undefined) modes.push("script");
  if (value.passthrough && value.patch === undefined) modes.push("passthrough");
  if (modes.length > 1) ctx.addIssue({ code: "custom", path: [modes[1]], message: `同一变体不能同时使用 ${modes.join("、")}` });
}).describe("替换响应体、修补真实响应、断网、脚本四种效果互斥。passthrough 可单用或与 patch 同用；delayMs 可叠加。");

const selections = z.record(id, id);
const variants = selections.describe("接口 id → 该接口内的变体 id");
const transition = z.strictObject({
  interface: id, variant: id, goto: id.optional(),
  remember: z.record(id, jsonPath).optional().describe("变量名 → 此次请求里的 JSON 路径"),
}).refine(on => on.goto !== undefined || Object.keys(on.remember ?? {}).length > 0, "流程触发时请指定 goto 或要记住的字段").meta({
  description: "goto 或非空 remember 至少填一项",
  anyOf: [
    { required: ["goto"] },
    { required: ["remember"], properties: { remember: { minProperties: 1 } } },
  ],
});
const state = z.strictObject({ id, label: label.optional(), variants: variants.optional(), on: z.array(transition).max(256).optional() });
const content = z.strictObject({
  interfaces: z.array(z.strictObject({ ...sourced, match, variants: z.array(variant).max(256) })).max(1024),
  dimensions: z.array(z.strictObject({ ...named, values: z.array(z.strictObject({ ...sourced, variants, loginProfile: label.optional() })).max(256) })).max(256),
  switches: z.array(z.strictObject({ ...named, variants })).max(256),
  flows: z.array(z.strictObject({ ...named, initial: id, states: z.array(state).min(1).max(256) })).max(256),
  scenes: z.array(z.strictObject({
    ...sourced, dimensions: selections.optional().describe("维度 id → 该维度的取值 id"),
    switches: z.array(id).max(256).optional(), entryUrl: z.union([path, httpUrl]).optional(),
    description: z.string().max(2000).optional(), loginProfile: label.optional(),
  })).max(1024),
});

export type MockContent = z.infer<typeof content>;
type IssuePath = (number | string)[];

// id 在所属列表内唯一。变体、维度取值和流程状态都只在父项的范围内解析。
export const mockContentSchema = content.superRefine((value, ctx) => {
  const issue = (path: IssuePath, message: string) => ctx.addIssue({ code: "custom", path, message });
  function index(items: { id: string }[], path: IssuePath) {
    const ids = new Set<string>();
    items.forEach((item, i) => {
      if (ids.has(item.id)) issue([...path, i, "id"], `重复的 id：${item.id}`);
      ids.add(item.id);
    });
    return ids;
  }
  function checkRef(ids: Set<string> | undefined, key: string, path: IssuePath, kind: string) {
    if (!ids?.has(key)) issue(path, `找不到${kind}：${key}`);
  }

  index(value.interfaces, ["interfaces"]);
  const variantIds = new Map(value.interfaces.map((item, i) => [item.id, index(item.variants, ["interfaces", i, "variants"])]));
  function checkVariant(api: string, variant: string, apiPath: IssuePath, variantPath: IssuePath) {
    if (variantIds.has(api)) checkRef(variantIds.get(api), variant, variantPath, `接口 ${api} 的变体`);
    else issue(apiPath, `找不到接口：${api}`);
  }
  function checkVariants(bindings: Record<string, string> | undefined, path: IssuePath) {
    for (const [api, variant] of Object.entries(bindings ?? {})) {
      checkVariant(api, variant, [...path, api], [...path, api]);
    }
  }

  index(value.dimensions, ["dimensions"]);
  const valueIds = new Map(value.dimensions.map((dim, i) => {
    const path = ["dimensions", i, "values"];
    dim.values.forEach((entry, j) => checkVariants(entry.variants, [...path, j, "variants"]));
    return [dim.id, index(dim.values, path)];
  }));
  const switchIds = index(value.switches, ["switches"]);
  value.switches.forEach((item, i) => checkVariants(item.variants, ["switches", i, "variants"]));

  index(value.flows, ["flows"]);
  value.flows.forEach((flow, i) => {
    const statesPath = ["flows", i, "states"];
    const states = index(flow.states, statesPath);
    checkRef(states, flow.initial, ["flows", i, "initial"], "流程初始状态");
    flow.states.forEach((state, j) => {
      checkVariants(state.variants, [...statesPath, j, "variants"]);
      state.on?.forEach((on, k) => {
        const path = [...statesPath, j, "on", k];
        checkVariant(on.interface, on.variant, [...path, "interface"], [...path, "variant"]);
        if (on.goto !== undefined) checkRef(states, on.goto, [...path, "goto"], "流程状态");
      });
    });
  });

  index(value.scenes, ["scenes"]);
  value.scenes.forEach((scene, i) => {
    for (const [dim, selected] of Object.entries(scene.dimensions ?? {})) {
      const path = ["scenes", i, "dimensions", dim];
      if (valueIds.has(dim)) checkRef(valueIds.get(dim), selected, path, `维度 ${dim} 的取值`);
      else issue(path, `找不到维度：${dim}`);
    }
    const seen = new Set<string>();
    scene.switches?.forEach((key, j) => {
      const path = ["scenes", i, "switches", j];
      checkRef(switchIds, key, path, "开关");
      if (seen.has(key)) issue(path, `重复的开关：${key}`);
      seen.add(key);
    });
  });

  if (JSON.stringify(value).length > contentLimit) issue([], "整份 Mock 内容最多 2M 字符");
}).describe("Mock 内容（紧凑 JSON 最多 2M 字符）。id 在各自的列表内唯一，引用须指向对应父项中的 id。");
