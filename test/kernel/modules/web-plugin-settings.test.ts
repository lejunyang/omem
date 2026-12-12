/// <reference path="../../../web/src/env.d.ts" />
import { createSSRApp, h } from "vue";
import { renderToString } from "vue/server-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PluginSettings from "../../../web/src/modules/plugins/components/PluginSettings.vue";

vi.mock("vue", async importOriginal => {
  const vue = await importOriginal<typeof import("vue")>();
  return { ...vue, onMounted: vue.onServerPrefetch };
});
const { get, put, toast } = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), toast: vi.fn() }));
vi.mock("../../../web/src/api.ts", () => ({ get, put }));
vi.mock("../../../web/src/store.ts", () => ({ toast }));

const fields = [
  { key: "token", label: "密钥", description: "", type: "text", secret: true, options: [], default: "" },
  { key: "address", label: "地址", description: "", type: "text", options: [], default: "" },
];
const values = { token: { set: false }, address: "https://example.com" };
type Editor = { saveInput(field: typeof fields[number], event: Event): Promise<void>; values: typeof values };
const change = (input: { value: string }) => ({ target: input } as unknown as Event);

beforeEach(() => {
  vi.stubGlobal("document", { activeElement: null });
  vi.stubGlobal("window", { addEventListener: vi.fn() });
  get.mockResolvedValue({ fields, values });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

async function open() {
  const saved = vi.fn();
  const app = createSSRApp({ render: () => h(PluginSettings, { plugin: "demo", title: "示例插件", onSaved: saved }) });
  let editor!: Editor;
  app.mixin({ created() {
    if (this.$.type === PluginSettings) editor = (this.$ as unknown as { setupState: Editor }).setupState;
  } });
  const context: { teleports?: Record<string, string> } = {};
  await renderToString(app, context);
  expect(context.teleports?.body).toContain('type="password"');
  expect(get).toHaveBeenCalledWith("/api/plugins/demo/settings");
  return { editor, saved };
}

it("keeps the secret while saving and clears it only after success", async () => {
  const { editor, saved } = await open();
  let complete!: (result: unknown) => void;
  put.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  const input = { value: "fixture-token" };
  const saving = editor.saveInput(fields[0], change(input));
  expect(input.value).toBe("fixture-token");
  expect(saved).not.toHaveBeenCalled();
  complete({ values: { ...values, token: { set: true } } });
  await saving;
  expect(input.value).toBe("");
  expect(editor.values.token).toEqual({ set: true });
  expect(toast).toHaveBeenCalledWith("已保存", "ok");
  expect(saved).toHaveBeenCalledTimes(1);
});

it.each(["网络错误", "HTTP 400: 密钥格式错误"])("keeps a failed secret and retries it (%s)", async message => {
  const { editor, saved } = await open();
  put.mockRejectedValueOnce(new Error(message)).mockResolvedValueOnce({ values: { ...values, token: { set: true } } });
  const input = { value: "fixture-token" };
  await editor.saveInput(fields[0], change(input));
  expect(input.value).toBe("fixture-token");
  expect(editor.values.token).toEqual({ set: false });
  expect(toast).toHaveBeenCalledWith(message, "error");
  expect(saved).not.toHaveBeenCalled();
  await editor.saveInput(fields[0], change(input));
  expect(put.mock.calls).toEqual([
    ["/api/plugins/demo/settings", { token: "fixture-token" }],
    ["/api/plugins/demo/settings", { token: "fixture-token" }],
  ]);
  expect(input.value).toBe("");
  expect(saved).toHaveBeenCalledTimes(1);
});

it("retains an ordinary setting's input after success or failure", async () => {
  const { editor } = await open();
  const input = { value: "https://new.example.com" };
  put.mockResolvedValueOnce({ values: { ...values, address: input.value } }).mockRejectedValueOnce(new Error("保存失败"));
  await editor.saveInput(fields[1], change(input));
  expect(input.value).toBe("https://new.example.com");
  await editor.saveInput(fields[1], change(input));
  expect(input.value).toBe("https://new.example.com");
});

it("leaves an empty secret unchanged without sending a save", async () => {
  const { editor, saved } = await open();
  await editor.saveInput(fields[0], change({ value: "" }));
  expect(put).not.toHaveBeenCalled();
  expect(saved).not.toHaveBeenCalled();
});
