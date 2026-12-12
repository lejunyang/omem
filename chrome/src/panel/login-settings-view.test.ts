import { describe, expect, test } from "vitest";
import { createUserStateProfile } from "../shared/user-state/user-state-profiles";
import type { LoginStateResult } from "../shared/user-state/user-state-settings";
import {
  addKeepName,
  configureErrorText,
  identityFromDraft,
  identityProblem,
  identityTryText,
  tryIdentityDraft,
  keepFromSelection,
  normalizeJsonPath,
  pickKey,
  pickRowsFromPage,
  pickRowsFromProfile,
  removeKeepName,
  selectionFromKeep,
  whoTargets,
  whoWatchKey
} from "./login-settings-view";

const site = "https://shop.example.test";
const state: LoginStateResult = {
  profiles: [],
  cookies: [
    { name: "sid", domain: "shop.example.test", path: "/", httpOnly: true, secure: true, session: false, partitioned: false, valueLength: 32 },
    { name: "variant", domain: "shop.example.test", path: "/", httpOnly: false, secure: false, session: true, partitioned: false, valueLength: 9 },
    { name: "variant", domain: "shop.example.test", path: "/scoped", httpOnly: false, secure: false, session: true, partitioned: false, valueLength: 14 }
  ],
  localStorage: [{ key: "token", valueLength: 7 }],
  sessionStorage: [{ key: "marker", valueLength: 8 }]
};

describe("只存这几项：勾选和 keep 互转", () => {
  test("同名 cookie 合成一行，长度取最长；三类按 Cookie、localStorage、sessionStorage 排", () => {
    const rows = pickRowsFromPage(state);
    expect(rows.map((row) => `${row.area}:${row.name}`)).toEqual(["cookies:sid", "cookies:variant", "localStorage:token", "sessionStorage:marker"]);
    expect(rows[1]).toMatchObject({ count: 2, length: 14, httpOnly: false, missing: false });
    expect(rows[0]).toMatchObject({ httpOnly: true, length: 32 });
  });

  test("keep 里有、这一页没有的键也列出来，标成现在没有，勾选时不会被悄悄去掉", () => {
    const keep = { cookies: ["sid", "gone"], localStorage: [], sessionStorage: ["marker"] };
    const rows = pickRowsFromPage(state, keep);
    expect(rows.find((row) => row.name === "gone")).toMatchObject({ area: "cookies", missing: true, length: null });
    // gone 排在 Cookie 组的末尾，不会跑到存储那几组后面
    expect(rows.map((row) => row.name).indexOf("gone")).toBe(2);
    const selected = selectionFromKeep(keep);
    expect([...selected].sort()).toEqual([pickKey("cookies", "gone"), pickKey("cookies", "sid"), pickKey("sessionStorage", "marker")].sort());
    expect(keepFromSelection(rows, selected)).toEqual(keep);
  });

  test("没有 keep 时一项都不预先勾；勾了几项换成 keep，类里按清单的顺序", () => {
    const rows = pickRowsFromPage(state);
    expect(selectionFromKeep(undefined).size).toBe(0);
    const keep = keepFromSelection(rows, new Set([pickKey("localStorage", "token"), pickKey("cookies", "variant"), pickKey("cookies", "sid")]));
    expect(keep).toEqual({ cookies: ["sid", "variant"], localStorage: ["token"], sessionStorage: [] });
  });

  test("这一页读不到时退回档案里已有的键，值只取长度", () => {
    const profile = createUserStateProfile({ id: "a", name: "测试账号 A", matchPatterns: [`${site}/*`], now: 1 });
    profile.cookieJar = [{ name: "sid", value: "x".repeat(20), domain: "shop.example.test", path: "/", secure: true, httpOnly: true }];
    profile.storageByScope = {
      s: { scope: { origin: site, topLevelSite: site, frameUrl: site }, localStorage: { token: "abc" }, sessionStorageByTab: { "1": { step: "ab" }, "2": { step: "abcd" } } }
    };
    const rows = pickRowsFromProfile(profile);
    expect(rows).toEqual([
      { area: "cookies", name: "sid", length: 20, count: 1, httpOnly: true, missing: false },
      { area: "localStorage", name: "token", length: 3, count: 1, httpOnly: false, missing: false },
      { area: "sessionStorage", name: "step", length: 4, count: 1, httpOnly: false, missing: false }
    ]);
    expect(JSON.stringify(rows)).not.toContain("abc");
  });

  test("标签的增删：空的、已有的不加", () => {
    const keep = { cookies: ["sid"], localStorage: [], sessionStorage: [] };
    expect(addKeepName(keep, "cookies", "  ")).toBeNull();
    expect(addKeepName(keep, "cookies", "sid")).toBeNull();
    expect(addKeepName(keep, "localStorage", " token ")).toEqual({ ...keep, localStorage: ["token"] });
    expect(removeKeepName(keep, "cookies", "sid")).toEqual({ ...keep, cookies: [] });
  });
});

describe("现在是谁：问哪几份、什么时候问", () => {
  const make = (id: string, identity = true, enabled = false) => {
    const profile = createUserStateProfile({ id, name: id, matchPatterns: [`${site}/*`], now: 1 });
    profile.enabled = enabled;
    if (identity) profile.identity = { url: `${site}/api/me`, path: "$.name" };
    return profile;
  };
  const matches = (_: unknown, url: string) => url.startsWith(site);

  test("在用的和选中的各问一次、同一份只问一次，没设探针的不问", () => {
    const a = make("a", true, true);
    const b = make("b");
    expect(whoTargets(a, b, `${site}/account`, matches).map((p) => p.id)).toEqual(["a", "b"]);
    expect(whoTargets(a, a, `${site}/account`, matches).map((p) => p.id)).toEqual(["a"]);
    expect(whoTargets(make("c", false), null, `${site}/`, matches)).toEqual([]);
  });

  test("检查的页面不在档案的站点里就不问；地址还不知道时照问", () => {
    expect(whoTargets(make("a", true, true), null, "https://other.example.test/", matches)).toEqual([]);
    expect(whoTargets(make("a", true, true), null, "", matches).map((p) => p.id)).toEqual(["a"]);
  });

  test("切换、换选中、改探针、页面跳走会重取；改名字、存值不会", () => {
    const a = make("a", true, true);
    const b = make("b");
    const base = whoWatchKey(a, b, `${site}/`, 3);
    expect(whoWatchKey({ ...a, name: "改了名", cookieJar: [] }, b, `${site}/`, 3)).toBe(base);
    expect(whoWatchKey(b, b, `${site}/`, 3)).not.toBe(base);
    expect(whoWatchKey(a, a, `${site}/`, 3)).not.toBe(base);
    expect(whoWatchKey(a, { ...b, identity: { url: `${site}/api/who`, path: "$.name" } }, `${site}/`, 3)).not.toBe(base);
    expect(whoWatchKey(a, b, `${site}/next`, 3)).not.toBe(base);
    expect(whoWatchKey(null, b, `${site}/`, 3)).not.toBe(base);
  });
});

describe("怎么看出现在是谁：表单的校验和错误", () => {
  const draft = { url: `${site}/api/me`, path: "data.user.name", label: "" };
  const profileSites = [`${site}/*`];

  test("字段路径补上开头的 $.", () => {
    expect(normalizeJsonPath("data.user.name")).toBe("$.data.user.name");
    expect(normalizeJsonPath("[0].name")).toBe("$[0].name");
    expect(normalizeJsonPath(' $["user.name"] ')).toBe('$["user.name"]');
    expect(normalizeJsonPath("")).toBe("");
  });

  test("合格的探针没有问题", () => {
    expect(identityProblem(draft, profileSites, ["shop.example.test"])).toBeNull();
    expect(identityProblem({ ...draft, path: '$["user.name"]' }, profileSites, ["*.example.test"])).toBeNull();
  });

  test("地址不完整、带 #、不同源的各说各的", () => {
    expect(identityProblem({ ...draft, url: "" }, profileSites, ["shop.example.test"])?.field).toBe("url");
    expect(identityProblem({ ...draft, url: "/api/me" }, profileSites, ["shop.example.test"])?.message).toContain("写完整");
    expect(identityProblem({ ...draft, url: `${site}/api/me#x` }, profileSites, ["shop.example.test"])?.message).toContain("#");
    expect(identityProblem({ ...draft, url: "https://other.example.test/api/me" }, profileSites, ["*.example.test"])?.message).toContain("同源");
  });

  test("不在助手站点名单里：带上去管理页的链接", () => {
    const problem = identityProblem(draft, profileSites, ["other.example.test"]);
    expect(problem).toMatchObject({ field: "url", sites: true });
    expect(problem?.message).toContain("允许助手使用的站点");
  });

  test("字段路径写法不对、说明太长", () => {
    expect(identityProblem({ ...draft, path: "" }, profileSites, ["shop.example.test"])?.field).toBe("path");
    expect(identityProblem({ ...draft, path: "data..name" }, profileSites, ["shop.example.test"])).toMatchObject({ field: "path" });
    expect(identityProblem({ ...draft, label: "字".repeat(201) }, profileSites, ["shop.example.test"])?.field).toBe("label");
  });

  test("后台的 zod 错误翻成“字段：原因”，中文原因原样显示", () => {
    const zod = JSON.stringify([{ code: "custom", path: ["identity", "url"], message: "身份探针地址不能带凭据或片段" }], null, 2);
    expect(configureErrorText(zod)).toBe("接口地址：身份探针地址不能带凭据或片段");
    expect(configureErrorText("身份探针须在档案的同源站点和助手站点名单里")).toBe("身份探针须在档案的同源站点和助手站点名单里");
    expect(configureErrorText(undefined)).toContain("没有说原因");
  });

  test("试一下的结果：取到、没取到、页面不对", () => {
    expect(identityTryText({ ok: true, label: "A" })).toEqual({ ok: true, text: "取到了：A" });
    expect(identityTryText({ ok: true }).ok).toBe(false);
    expect(identityTryText({ ok: false, error: "身份探针须在档案的同源站点和助手站点名单里" }).text).toContain("DevTools 正在检查的这个标签页");
    expect(identityTryText({ ok: false, error: "超时" }).text).toBe("没取到：超时");
  });

  test("试一下拿表单里的草稿去取，只调探针、不经保存", async () => {
    const calls: unknown[] = [];
    const outcome = await tryIdentityDraft({ url: ` ${site}/api/me `, path: "account", label: " " }, profileSites, ["shop.example.test"], async (identity) => {
      calls.push(identity);
      return { ok: true, label: "A" };
    });
    // 草稿原样带过去（补 $.、去空白、空说明不带）；函数没有保存的入口，结果直接显示
    expect(calls).toEqual([{ url: `${site}/api/me`, path: "$.account" }]);
    expect(outcome).toEqual({ result: { ok: true, text: "取到了：A" } });
  });

  test("试一下前本地校验不过：不发消息，返回原因", async () => {
    let called = false;
    const outcome = await tryIdentityDraft({ ...draft, url: "https://other.example.test/api/me" }, profileSites, ["*.example.test"], async () => {
      called = true;
      return { ok: true, label: "A" };
    });
    expect(called).toBe(false);
    expect(outcome).toMatchObject({ problem: { field: "url" } });
    const notListed = await tryIdentityDraft(draft, profileSites, ["other.example.test"], async () => ({ ok: true, label: "A" }));
    expect(notListed).toMatchObject({ problem: { sites: true } });
    expect("problem" in notListed && notListed.problem.message).toContain("才能保存或试");
  });

  test("identityFromDraft 和保存用的是同一份写法", () => {
    expect(identityFromDraft({ url: `${site}/api/me`, path: "data.name", label: " 工号 " })).toEqual({ url: `${site}/api/me`, path: "$.data.name", label: "工号" });
  });
});
