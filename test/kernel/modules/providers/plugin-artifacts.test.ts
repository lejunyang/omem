import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { artifactFile, listArtifacts } from "../../../../src/kernel/agent/run/artifacts.ts";
import { createRun } from "../../../../src/kernel/agent/run/runs.ts";
import { one } from "../../../../src/core/db.ts";
import { createUser } from "../../../../src/core/users.ts";
import { MAX_PLUGIN_ARTIFACT, savePluginArtifact } from "../../../../src/kernel/modules/plugins/artifacts.ts";
import { testApp } from "../../../helpers.ts";

/** A plugin tool keeping bytes (PluginContext.saveArtifact): on the run, or as the caller's stored file. */
const PNG = new Uint8Array(Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex"));

describe("plugin artifacts", () => {
  it("keeps bytes on the run as one of its artifacts", async () => {
    const app = await testApp();
    const r = await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "渲染" });
    const a = await savePluginArtifact(app, { userId: "owner", runId: r.id, plugin: "figma" }, { name: "../登录页.png", data: PNG, caption: "登录页" });
    expect(a).toMatchObject({ kind: "artifact", name: "登录页.png", mime: "image/png", size: PNG.length });
    expect(a.id).toMatch(/^af/);
    expect(existsSync(a.path!)).toBe(true);
    expect(readFileSync(a.path!)).toEqual(Buffer.from(PNG));
    const list = await listArtifacts(app, r.id);
    expect(list.map((x) => [x.id, x.caption])).toEqual([[a.id, "登录页"]]);
    const [token, ...rest] = a.url.replace("/api/artifacts/", "").split("/");
    expect((await artifactFile(app, token, rest.join("/")))?.file).toBe(a.path);
  });

  it("keeps bytes as the caller's stored file when there is no run", async () => {
    const app = await testApp();
    await createUser(app, { name: "小林", id: "lin" });
    const a = await savePluginArtifact(app, { userId: "lin", runId: null, plugin: "figma" }, { name: "frame.png", data: PNG });
    expect(a.kind).toBe("file");
    expect(a.id).toMatch(/^file:[a-f0-9]{16}\.png$/);
    expect(a.url).toBe(`/api/files/${a.id.slice(5)}`);
    expect(await one(app.db, "select 1 from stored_file_uploads where name = ? and user_id = ?", a.id.slice(5), "lin")).toBeTruthy();
    // The same bytes again: the same file.
    expect((await savePluginArtifact(app, { userId: "lin", runId: null, plugin: "figma" }, { name: "again.png", data: PNG })).id).toBe(a.id);
  });

  it("refuses what is too big or has no name", async () => {
    const app = await testApp();
    await expect(savePluginArtifact(app, { userId: "owner", runId: null, plugin: "figma" }, { name: "big.png", data: new Uint8Array(MAX_PLUGIN_ARTIFACT + 1) })).rejects.toThrow(/上限/);
    await expect(savePluginArtifact(app, { userId: "owner", runId: null, plugin: "figma" }, { name: " ", data: PNG })).rejects.toThrow(/name/);
  });
});
