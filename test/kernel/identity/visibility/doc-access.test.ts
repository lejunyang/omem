import { execFileSync } from "node:child_process";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "../../../../src/core/app.ts";
import { one, run } from "../../../../src/core/db.ts";
import { createSpace, updateSpace } from "../../../../src/core/spaces.ts";
import { addMember, createUser } from "../../../../src/core/users.ts";
import { setAuthFetchForTests } from "../../../../src/kernel/identity/connections/providers.ts";
import { storeConnection } from "../../../../src/kernel/identity/vault.ts";
import { askFeishuAbout, sourceReadable, sourceVisible, visibleHits } from "../../../../src/kernel/identity/visibility.ts";
import { registeredExtensions } from "../../../../src/kernel/modules/extension-points.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { saveLarkSecret } from "../../../../src/adapters/channels/lark/lark-setup.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

// Documents shown “by Feishu permission” (kernel/identity/visibility.ts): Feishu is asked, as the person,
// through the Feishu module's `docAccess`. With the module on, every answer is what it was before the
// move; with it off nobody is asked, which is the “not answered” branch: kept out now, asked again later.

const apps: App[] = [];
const RETRY = 10 * 60_000;
const CHECK = "（要先核对你在飞书里对这篇文档的阅读权限，读它时会核对）";

afterEach(async () => {
  setAuthFetchForTests(null);
  vi.restoreAllMocks();
  syncModules({ modules: { disabled: [] } });
  for (const app of apps.splice(0)) app.db.close();
  await setImmediate();
});

function fixture() {
  const app = testApp();
  apps.push(app);
  testLarkConfig(app).appId = "cli_test";
  createSpace(app, { id: "proj", name: "项目 A" });
  updateSpace(app, "proj", { settings: { larkAccess: true } });
  for (const id of ["ann", "bob"]) {
    createUser(app, { id, name: id === "ann" ? "小安" : "小王" });
    addMember(app, "proj", id, "editor");
  }
  const connect = (userId: string) => storeConnection(app, { userId, provider: "lark", accountId: `on_${userId}`, accountName: userId, scopes: [], accessToken: `at_${userId}`, expiresIn: 7200 });
  connect("ann");
  // The owner has a connection too: nobody else's ask may fall back to it.
  connect("owner");
  const asked: string[] = [];
  // Feishu: ann may view doc_ok, nobody doc_no; doc_err answers with an error code, doc_down does not answer.
  setAuthFetchForTests((async (url: string | URL | Request, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    asked.push(`${String(url)} ${auth}`);
    if (String(url).includes("/doc_err/")) return new Response(JSON.stringify({ code: 99991679, msg: "Unauthorized." }), { status: 400 });
    if (String(url).includes("/doc_down/")) throw new Error("示例：网络断了");
    return new Response(JSON.stringify({ code: 0, data: { auth_result: String(url).includes("/doc_ok/") && auth === "Bearer at_ann" } }));
  }) as typeof fetch);
  let n = 0;
  const doc = (documentId: string, uri = `https://tenant.larkoffice.com/docx/${documentId}?v=${n++}`) =>
    upsertSource(app, { spaceId: "proj", kind: "doc", uri, title: documentId, text: `飞书文档 ${documentId} 的正文`, meta: { documentId } }).id;
  const access = (sourceId: string, userId: string) => one<{ allowed: number }>(app.db, "select allowed from source_access where source_id = ? and user_id = ?", sourceId, userId)?.allowed ?? null;
  const url = (token: string, type = "docx", host = "open.feishu.cn") => `https://${host}/open-apis/drive/v1/permissions/${token}/members/auth?type=${type}&action=view`;
  return { app, asked, doc, access, url, connect };
}

const states = [["飞书开着", false], ["飞书关着", true]] as const;
const close = (off: boolean) => { if (off) syncModules({ modules: { disabled: ["lark"] } }); };

describe("按飞书权限显示的文档经 docAccess 核对", () => {
  it.each(states)("%s：四种回答（能看、不能看、接口报错、没有连接）", async (_label, off) => {
    const { app, asked, doc, access, url } = fixture();
    const ok = doc("doc_ok"), no = doc("doc_no"), err = doc("doc_err"), down = doc("doc_down");
    close(off);
    expect(sourceVisible(app, "ann", ok)).toBe("check");
    const answers = {
      能看: await sourceReadable(app, "ann", ok),
      不能看: await sourceReadable(app, "ann", no),
      接口报错: await sourceReadable(app, "ann", err),
      没有回应: await sourceReadable(app, "ann", down),
      没有连接: await sourceReadable(app, "bob", ok),
    };
    expect(answers).toEqual({ 能看: !off, 不能看: false, 接口报错: false, 没有回应: false, 没有连接: false });
    // Only Feishu's answers are kept, a day; a failed or unasked check leaves nothing behind.
    expect([access(ok, "ann"), access(no, "ann"), access(err, "ann"), access(down, "ann"), access(ok, "bob")])
      .toEqual(off ? [null, null, null, null, null] : [1, 0, null, null, null]);
    // As ann, with ann's own connection; bob has none and is not asked with anyone else's.
    expect(asked).toEqual(off ? [] : [
      `${url("doc_ok")} Bearer at_ann`, `${url("doc_no")} Bearer at_ann`, `${url("doc_err")} Bearer at_ann`, `${url("doc_down")} Bearer at_ann`,
    ]);
    // The owner is not checked, on or off.
    expect(await sourceReadable(app, "owner", no)).toBe(true);
    expect(asked).toHaveLength(off ? 0 : 4);
  });

  it.each(states)("%s：没问到的十分钟内不再问，过后再问", async (_label, off) => {
    const { app, asked, doc, url, connect } = fixture();
    const err = doc("doc_err"), ok = doc("doc_ok");
    close(off);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    expect(await sourceReadable(app, "ann", err)).toBe(false);
    expect(await sourceReadable(app, "bob", ok)).toBe(false);
    connect("bob");
    expect(await sourceReadable(app, "ann", err)).toBe(false);
    expect(await sourceReadable(app, "bob", ok)).toBe(false);
    expect(asked).toEqual(off ? [] : [`${url("doc_err")} Bearer at_ann`]);
    clock.mockReturnValue(start + RETRY + 1);
    expect(await sourceReadable(app, "ann", err)).toBe(false);
    expect(await sourceReadable(app, "bob", ok)).toBe(false);
    expect(asked).toEqual(off ? [] : [`${url("doc_err")} Bearer at_ann`, `${url("doc_err")} Bearer at_ann`, `${url("doc_ok")} Bearer at_bob`]);
  });

  it("关着时非本人看不到，开回来过了重试间隔再问就能看到", async () => {
    const { app, asked, doc, access, url } = fixture();
    const ok = doc("doc_ok");
    close(true);
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    expect(await sourceReadable(app, "ann", ok)).toBe(false);
    expect(await askFeishuAbout(app, "ann", ok)).toBe(false);
    syncModules({ modules: { disabled: [] } });
    // The same “not answered” branch as a failed call: asked again once the interval has passed.
    expect(await sourceReadable(app, "ann", ok)).toBe(false);
    expect(asked).toEqual([]);
    clock.mockReturnValue(start + RETRY + 1);
    expect(await sourceReadable(app, "ann", ok)).toBe(true);
    expect(asked).toEqual([`${url("doc_ok")} Bearer at_ann`]);
    expect(access(ok, "ann")).toBe(1);
  });

  it.each(states)("%s：经群里链接问（askFeishuAbout）", async (_label, off) => {
    const { app, asked, doc, url } = fixture();
    const ok = doc("doc_ok"), no = doc("doc_no");
    close(off);
    expect(await askFeishuAbout(app, "ann", ok)).toBe(!off);
    expect(await askFeishuAbout(app, "ann", no)).toBe(false);
    expect(await askFeishuAbout(app, "bob", ok)).toBe(false);
    expect(asked).toEqual(off ? [] : [`${url("doc_ok")} Bearer at_ann`, `${url("doc_no")} Bearer at_ann`]);
  });

  it.each(states)("%s：搜索在答复未知时只给标题，后台核对", async (_label, off) => {
    const { app, asked, doc, access, url } = fixture();
    const ok = doc("doc_ok");
    close(off);
    const [hit] = visibleHits(app, "ann", [{ sourceId: ok, snippet: "飞书文档 doc_ok 的正文", spaceId: "proj" }]);
    expect(hit).toMatchObject({ sourceId: ok, snippet: CHECK, access: "check" });
    await vi.waitFor(() => expect(off || asked.length === 1).toBe(true));
    await setImmediate();
    expect(asked).toEqual(off ? [] : [`${url("doc_ok")} Bearer at_ann`]);
    expect(access(ok, "ann")).toBe(off ? null : 1);
  });

  it.each(states)("%s：已有的一天内答复照旧（这一批没有改）", async (_label, off) => {
    const { app, asked, doc } = fixture();
    const yes = doc("doc_ok"), no = doc("doc_no");
    run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,?,?)", yes, "ann", 1, new Date().toISOString());
    run(app.db, "insert into source_access(source_id,user_id,allowed,checked_at) values(?,?,?,?)", no, "ann", 0, new Date().toISOString());
    close(off);
    expect(await sourceReadable(app, "ann", yes)).toBe(true);
    expect(await sourceReadable(app, "ann", no)).toBe(false);
    expect(asked).toEqual([]);
  });

  it("租户品牌和文档类型照旧拼进请求", async () => {
    const { app, asked, doc, url } = fixture();
    const sheet = doc("doc_ok", "https://tenant.larkoffice.com/sheets/doc_ok");
    const wiki = doc("doc_no", "https://tenant.larkoffice.com/wiki/doc_no");
    run(app.db, "insert into wiki_nodes(token, obj_token, obj_type) values('wik_a', 'doc_no', 'bitable')");
    expect(await sourceReadable(app, "ann", sheet)).toBe(true);
    expect(await sourceReadable(app, "ann", wiki)).toBe(false);
    saveLarkSecret(app.home, { appId: "cli_test", appSecret: "示例密钥", brand: "lark" });
    const intl = doc("doc_ok");
    expect(await sourceReadable(app, "ann", intl)).toBe(true);
    expect(asked).toEqual([
      `${url("doc_ok", "sheet")} Bearer at_ann`, `${url("doc_no", "bitable")} Bearer at_ann`, `${url("doc_ok", "docx", "open.larksuite.com")} Bearer at_ann`,
    ]);
  });

  it("docAccess 只由飞书登记，关掉后为空，开回来是同一个处理者", async () => {
    const { docAccessOf } = await import("../../../../src/kernel/identity/visibility/doc-access.ts");
    expect(registeredExtensions("docAccess").map((entry) => entry.module)).toEqual(["lark"]);
    const opened = docAccessOf("lark");
    expect(opened?.channel).toBe("lark");
    expect(docAccessOf("telegram")).toBeNull();
    syncModules({ modules: { disabled: ["lark"] } });
    expect(docAccessOf("lark")).toBeNull();
    syncModules({ modules: { disabled: [] } });
    expect(docAccessOf("lark")).toBe(opened);
  });

  it.each([
    "src/kernel/identity/visibility/doc-access.ts", "src/kernel/identity/visibility.ts", "src/adapters/channels/lark/docs/doc-access.ts",
  ])("%s 能单独作为原生 ESM 入口加载", (entry) => {
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify("./" + entry)}); console.log('loaded')`],
      { encoding: "utf8", windowsHide: true }).trim()).toBe("loaded");
  });
});
