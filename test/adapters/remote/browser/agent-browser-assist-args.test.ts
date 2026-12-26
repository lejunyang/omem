import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { attachAgentPage, closeSession } from "../../../../src/adapters/remote/sessions.ts";
import { cachedProbe } from "../../../../src/adapters/remote/settings.ts";
import { testApp } from "../../../helpers.ts";

// An agent's page starts `aad assist` at once (it holds the page's request gate). Started with the codecs on
// "auto" it tries every video encoder again, 15 s for one that never emits a frame, longer than the wait for it.
it("助手开的浏览器起 aad assist 时用检查过的编码器；还没检查过时只给图片编码并在后台检查一次", async () => {
  const app = await testApp(), root = mkdtempSync(join(tmpdir(), "assist-args-"));
  const log = join(root, "calls"), aad = join(root, "aad");
  writeFileSync(log, "");
  writeFileSync(aad, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("aad 0.0.9"); return; }
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (args.includes("--probe-video")) { console.log(JSON.stringify({ ffmpeg: { path: "/usr/bin/ffmpeg" }, encoders: { h264: "libx264", vp9: "libvpx-vp9" } })); return; }
const server = require("node:http").createServer((req, res) => res.end("viewer"));
server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ websocket: "ws://127.0.0.1:" + server.address().port + "/ws", token: "t" })));
`, { mode: 0o755 });
  vi.stubEnv("OMEM_TOOL_AAD", aad);
  const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as string[]);
  const attach = (pageId: string) => attachAgentPage(app, { userId: "owner", runId: "r1", spaceId: "personal", profile: "demo", pageId, port: 9222, detach() {} });
  const opened: string[] = [];
  try {
    const first = await attach("P1");
    opened.push(first.session.id);
    const assist = calls().find(a => a[0] === "assist" && !a.includes("--probe-video"))!;
    expect(assist.slice(0, 5)).toEqual(["assist", "--browser-port", "9222", "--page", "P1"]);
    expect(assist[assist.indexOf("--codecs") + 1]).toBe("tiles,webp,jpeg");
    expect(assist).not.toContain("--encoder");
    await expect.poll(async () => (await cachedProbe(app))?.encoders).toEqual({ h264: "libx264", vp9: "libvpx-vp9" });

    const second = await attach("P2");
    opened.push(second.session.id);
    const next = calls().filter(a => a[0] === "assist" && a.includes("P2"))[0]!;
    expect(next[next.indexOf("--codecs") + 1]).toBe("webp,jpeg,tiles,h264,vp9");
    expect(next.filter((_, i) => next[i - 1] === "--encoder")).toEqual(["libx264", "libvpx-vp9"]);
    // Checked once: the second page did not check again.
    expect(calls().filter(a => a.includes("--probe-video"))).toHaveLength(1);
  } finally {
    for (const id of opened) await closeSession(app, id);
    vi.unstubAllEnvs(); app.db.close();
    rmSync(root, { recursive: true, force: true }); rmSync(app.home, { recursive: true, force: true });
  }
});
