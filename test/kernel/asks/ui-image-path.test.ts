import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool, issueToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { createThread } from "../../../src/kernel/agent/session/threads.ts";
import { checkView, viewSchema, type ViewComponent } from "../../../src/kernel/asks/ui-blocks.ts";
import { one, run } from "../../../src/core/db.ts";
import { viewCard } from "../../../src/adapters/channels/lark/cards/lark-asks.ts";
import { cardImages } from "../../../src/adapters/channels/lark/cards/lark-ui.ts";
import { setLarkBotClient } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import { testApp } from "../../helpers.ts";

/** The smallest PNG header the host recognizes as a picture. */
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);

/** A run in a conversation whose commands run in a sandbox with its own /tmp (a folder on the host). */
async function sandboxed() {
  const app = await testApp();
  const t = await createThread(app, { spaceId: "personal", channel: "web", userId: "owner" });
  const runId = `r_${Math.random().toString(36).slice(2, 10)}`;
  await run(app.db, "insert into runs(id,kind,space_id,status,title,input,created_at) values(?,?,?,?,?,?,?)", runId, "ask", "personal", "running", "t", JSON.stringify({ conversationId: t.id }), new Date().toISOString());
  const privateTmp = mkdtempSync(join(tmpdir(), "omem-tmp-"));
  const ctx = (await toolContextForToken(app, issueToolToken({ userId: "owner", runId, spaceId: "personal", spaces: null, tools: null, actor: "agent",
    commandSandbox: { profile: {} as never, workspace: { ro: [], rw: [], privateTmp } } })))!;
  return { app, thread: t, runId, ctx, privateTmp };
}

afterEach(() => setLarkBotClient("main", null));

describe("pictures in a view", () => {
  it("addresses only this machine can open are refused, with what to do instead", () => {
    for (const url of ["http://127.0.0.1:48731/a.png", "http://localhost:8000/a.png", "http://[::1]/a.png", "http://0.0.0.0/a.png"]) {
      const r = viewSchema.safeParse([{ type: "image", url }]);
      expect(r.success).toBe(false);
      expect(JSON.stringify(r.error?.issues)).toContain("改用 path");
    }
    expect(viewSchema.safeParse([{ type: "image", url: "https://example.com/a.png" }]).success).toBe(true);
    expect(() => checkView(viewSchema.parse([{ type: "image" }]) as ViewComponent[])).toThrow(/url 和 path 给一个/);
    expect(() => checkView(viewSchema.parse([{ type: "image", url: "https://example.com/a.png", path: "a.png" }]) as ViewComponent[])).toThrow(/url 和 path 给一个/);
  });

  it("show with a file from the sandbox's /tmp: stored for the run and shown by omem's own address", async () => {
    const { app, runId, ctx, privateTmp } = await sandboxed();
    mkdirSync(join(privateTmp, "out"));
    writeFileSync(join(privateTmp, "out", "before-after.png"), PNG);
    const r = await callTool(ctx, "show", { title: "对比图", components: [{ type: "image", path: "/tmp/out/before-after.png", caption: "改造前后" }] });
    expect(r.text).toMatch(/已放在这一轮回答的下面/);
    const view = (await one<{ components: string }>(app.db, "select components from ui_views where run_id = ?", runId))!;
    const [img] = JSON.parse(view.components);
    expect(img.url).toMatch(/^\/api\/files\/[a-f0-9]{16}\.png$/);
    expect(img.path).toBeUndefined();
    // On the run, so whoever may read the run may open the file.
    const ev = (await one<{ data: string }>(app.db, "select data from run_events where run_id = ? and type = 'image'", runId))!;
    expect(JSON.parse(ev.data)).toMatchObject({ name: img.url.slice("/api/files/".length), url: img.url });
  });

  it("nothing outside what the run sees, and only real pictures", async () => {
    const { ctx, privateTmp } = await sandboxed();
    const outside = mkdtempSync(join(tmpdir(), "omem-other-"));
    writeFileSync(join(outside, "secret.png"), PNG);
    symlinkSync(join(outside, "secret.png"), join(privateTmp, "link.png"));
    writeFileSync(join(privateTmp, "notes.png"), "not a picture");
    expect((await callTool(ctx, "show", { components: [{ type: "image", path: join(outside, "secret.png") }] })).text).toMatch(/找不到图片/);
    expect((await callTool(ctx, "show", { components: [{ type: "image", path: "/tmp/link.png" }] })).text).toMatch(/找不到图片/);
    expect((await callTool(ctx, "show", { components: [{ type: "image", path: "/tmp/../etc/passwd" }] })).text).toMatch(/找不到图片/);
    expect((await callTool(ctx, "show", { components: [{ type: "image", path: "/tmp/notes.png" }] })).text).toMatch(/不是 png/);
  });

  it("a Feishu card uploads the stored file itself; a picture it could not upload says why, without a dead address", async () => {
    const { app, runId, ctx, privateTmp } = await sandboxed();
    app.config.webUrl = "https://omem.example.test";
    writeFileSync(join(privateTmp, "chart.png"), PNG);
    await callTool(ctx, "show", { components: [{ type: "image", path: "/tmp/chart.png", caption: "趋势" }] });
    const components = JSON.parse((await one<{ components: string }>(app.db, "select components from ui_views where run_id = ?", runId))!.components) as ViewComponent[];
    const uploaded: number[] = [];
    setLarkBotClient("main", { im: { image: { create: async ({ data }: { data: { image: Buffer } }) => (uploaded.push(data.image.length), { image_key: "img_1" }) } } } as never);
    const images = await cardImages(components, "main", app);
    expect(uploaded).toEqual([PNG.length]);
    const card = JSON.stringify(await viewCard(app, { id: "uv1", title: "趋势", components }, images));
    expect(card).toContain("img_1");
    // Everything is on the card: no link to a page with nothing more.
    expect(card).not.toContain("在网页上查看");

    const local = [{ type: "image", url: "http://127.0.0.1:48731/a.png", caption: "对比" }] as ViewComponent[];
    const failed = JSON.stringify(await viewCard(app, { id: "uv2", title: "对比", components: local }, await cardImages(local, "main", app)));
    expect(failed).toContain("图片没传上来（地址只有生成它的那台机器能打开）");
    expect(failed).not.toContain("127.0.0.1");
    expect(failed).toContain("在网页上查看");
  });
});
