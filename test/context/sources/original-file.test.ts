import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { callTool, issueToolToken, revokeToolToken, toolContextForToken } from "../../../src/agents/tools.ts";
import { upsertSource } from "../../../src/context/sources/store.ts";
import { createRun } from "../../../src/kernel/agent/run/runs.ts";
import { testApp } from "../../helpers.ts";

it("read_source 给出的原始文件在这一轮的临时目录里：数据目录在沙箱里看不到", async () => {
  const app = await testApp();
  const runId = (await createRun(app, { userId: "owner", kind: "ask", spaceId: "personal", title: "示例", input: {} })).id;
  const token = issueToolToken({ actor: "agent", userId: "owner", runId, spaceId: "personal", spaces: ["personal"], tools: new Set(["read_source"]) });
  try {
    mkdirSync(app.filesDir, { recursive: true });
    for (const [kind, name] of [["doc", "0123456789abcdef.xlsx"], ["image", "0123456789abcdef.png"]] as const) {
      writeFileSync(join(app.filesDir, name), "fixture " + kind);
      const { id } = await upsertSource(app, { spaceId: "personal", kind, uri: "upload/" + name, title: name, text: "表格内容", meta: { original: name } });
      const { text } = await callTool((await toolContextForToken(app, token))!, "read_source", { source: id });
      const path = /原始文件：(.+?)(?:（图片|\n)/.exec(text)?.[1];
      expect(path, text).toBe(join(app.runsDir, runId, "scratch", "files", name));
      expect(existsSync(path!)).toBe(true);
      expect(readFileSync(path!, "utf8")).toBe("fixture " + kind);
    }
  } finally { await revokeToolToken(token); app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});
