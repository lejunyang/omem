import { afterEach, expect, it, vi } from "vitest";
import { createUserStateProfile, USER_STATE_PROFILE_STORAGE_KEY } from "./user-state-profiles.ts";
import { useUserStateContext } from "./use-user-state-context.ts";

vi.mock("vue", async importOriginal => ({ ...await importOriginal<typeof import("vue")>(), onMounted: () => {}, onBeforeUnmount: () => {} }));
afterEach(() => vi.unstubAllGlobals());

it.each([
  { patch: { keep: undefined }, fields: { keep: null } },
  { patch: { identity: { url: "https://shop.example.test/me", path: "$.name" } }, fields: { identity: { url: "https://shop.example.test/me", path: "$.name" } } },
  { patch: { identity: undefined }, fields: { identity: null } },
])("旧设定编辑调用经 configure 保存，不直接写档案：$fields", async ({ patch, fields }) => {
  const profile = createUserStateProfile({ id: "p1", name: "账号 A", matchPatterns: ["https://shop.example.test/*"], now: 1 });
  const set = vi.fn();
  const sendMessage = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("chrome", { runtime: { sendMessage }, storage: { local: {
    get: async () => ({ [USER_STATE_PROFILE_STORAGE_KEY]: [profile] }), set,
  } } });
  const context = useUserStateContext();
  context.profiles.value = [profile];
  await context.updateProfile("p1", patch);
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ type: "omem-user-state:configure", settings: { profile: "p1", sites: profile.matchPatterns, ...fields } });
  expect(set).not.toHaveBeenCalled();
});

it("草稿试取只发 identity 消息，不调用 configure 或写本地", async () => {
  const identity = { url: "https://shop.example.test/me", path: "$.name" };
  const set = vi.fn();
  const sendMessage = vi.fn(async () => ({ ok: true, identity: { label: "账号 A" } }));
  vi.stubGlobal("chrome", { runtime: { sendMessage }, storage: { local: { set } } });
  const context = useUserStateContext();
  expect(await context.probeIdentity("p1", 7, identity)).toEqual({ ok: true, label: "账号 A" });
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ type: "omem-user-state:identity", profileId: "p1", tabId: 7, identity });
  expect(set).not.toHaveBeenCalled();
});
