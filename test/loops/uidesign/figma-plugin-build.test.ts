import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPlugin, inlineHtml, manifestFor, omemTarget } from "../../../packages/figma-plugin/build.ts";
import { checkBase, OmemClient } from "../../../packages/figma-plugin/src/client.ts";

describe("Figma 插件的构建", () => {
  it("没给地址、不是 https 时报错；本机地址进 devAllowedDomains", () => {
    expect(() => omemTarget(undefined)).toThrow("要给 omem 的地址");
    expect(() => omemTarget("http://omem.example.com")).toThrow("要用 https");
    expect(() => manifestFor("https://omem.example.com", { devUrl: "https://dev.example.com" })).toThrow("只能是本机地址");
    expect(manifestFor("https://omem.example.com/some/path").networkAccess).toEqual({ allowedDomains: ["https://omem.example.com"], reasoning: expect.any(String) });
    expect(manifestFor("http://localhost:4327").networkAccess).toMatchObject({ allowedDomains: ["none"], devAllowedDomains: ["http://localhost:4327"] });
    expect(manifestFor("https://omem.example.com", { devUrl: "http://127.0.0.1:5183", id: "123" })).toMatchObject({ id: "123", documentAccess: "dynamic-page", networkAccess: { devAllowedDomains: ["http://127.0.0.1:5183"] } });
  });

  it("内联的脚本里出现 </script 也不会提前结束标签", () => {
    expect(inlineHtml("<style>/*STYLE*/</style><script>/*SCRIPT*/</script>", "a{}", "x='</script>'")).toBe("<style>a{}</style><script>x='<\\/script>'</script>");
  });

  it("打出三个文件，地址写进 manifest 和界面", { timeout: 120_000 }, async () => {
    const out = mkdtempSync(join(tmpdir(), "omem-figma-plugin-"));
    try {
      await expect(buildPlugin({}, out)).rejects.toThrow("要给 omem 的地址");
      await buildPlugin({ OMEM_URL: "https://omem.example.com" }, out);
      const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
      expect(manifest).toMatchObject({ main: "code.js", ui: "ui.html", networkAccess: { allowedDomains: ["https://omem.example.com"] } });
      const html = readFileSync(join(out, "ui.html"), "utf8");
      expect(html).toContain("https://omem.example.com");
      expect(html).not.toContain("/*SCRIPT*/");
      const code = readFileSync(join(out, "code.js"), "utf8");
      expect(code).toContain("JSON_REST_V1");
      expect(code).not.toMatch(/\?\.|\?\?/);
    } finally { rmSync(out, { recursive: true, force: true }); }
  });
});

describe("插件界面连 omem 的客户端", () => {
  it("只接受 https 或本机地址，请求只带插件令牌、不带 cookie", async () => {
    expect(() => checkBase("http://omem.example.com")).toThrow("https");
    expect(checkBase("https://omem.example.com/x")).toBe("https://omem.example.com");
    const seen: { url: string; init: RequestInit }[] = [];
    const c = new OmemClient("https://omem.example.com", null, "00000000-0000-4000-8000-000000000000", async (url, init) => {
      seen.push({ url, init });
      if (url.endsWith("/pair")) return new Response(JSON.stringify({ token: "ofp_x", user: "小王" }));
      return new Response(JSON.stringify({ error: "插件的配对已作废" }), { status: 401 });
    });
    expect(await c.pair("ABCD-EFGH")).toEqual({ token: "ofp_x", user: "小王" });
    await expect(c.poll()).rejects.toMatchObject({ status: 401, message: "插件的配对已作废" });
    expect(seen[1].url).toBe("https://omem.example.com/api/uidesign/figma-plugin/poll?session=00000000-0000-4000-8000-000000000000");
    expect(seen[1].init).toMatchObject({ credentials: "omit", headers: { authorization: "Bearer ofp_x" } });
  });
});
