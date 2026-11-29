import { expect, test } from "vitest";
import { commands } from "vitest/browser";

interface Entry { type: string; message: string; stack?: string; file?: string; line?: number }

declare module "vitest/browser" {
  interface BrowserCommands {
    runDiagnosticBufferScenario(origin: string): Promise<{
      startup: Entry[]; data: { late: boolean; raw: string }; reloaded: Entry[];
      late: { late: boolean; dump: string; notice: unknown };
    }>;
  }
}

test("授权页从首段脚本记录报错，开关控制 console，两类记录分别限量", async () => {
  const { startup, data, reloaded, late } = await commands.runDiagnosticBufferScenario(location.origin);
  expect(startup).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "error", message: expect.stringContaining("startup"), file: expect.stringContaining("diagnostic-fixture.html") }),
    expect.objectContaining({ type: "unhandledrejection", message: "rejected", stack: expect.stringContaining("diagnostic-fixture.html") }),
    expect.objectContaining({ type: "resource", file: expect.stringContaining("missing-diagnostic.css") }),
    expect.objectContaining({ type: "resource", file: expect.stringContaining("missing-diagnostic.js") }),
    expect.objectContaining({ type: "resource", file: expect.stringContaining("missing-diagnostic.png") })
  ]));
  expect(startup.some(e => e.type.startsWith("console."))).toBe(false);
  expect(data.late).toBe(false);
  expect(late.late).toBe(true);
  expect(JSON.parse(late.dump).errors).toEqual([expect.objectContaining({ type: "error", message: "after injection" })]);
  expect(late.notice).toEqual({ type: "omem-diag:page-changed" });
  const errors: Entry[] = JSON.parse(data.raw).errors;
  expect(errors.filter(e => e.type === "error").map(e => e.message)).toEqual(Array.from({ length: 20 }, (_, i) => "error " + (i + 35)));
  expect(errors.filter(e => e.type === "console.error").map(e => e.message)).toEqual(Array.from({ length: 49 }, (_, i) => "console " + (i + 6)));
  const last = errors.at(-1)!;
  expect(last.type).toBe("console.warn");
  expect(last.message).toHaveLength(2048);
  expect(last.message).toContain("<button> 参数中的异常");
  expect(last.message).not.toContain("节点正文");
  expect(last.message).toContain("id: 42");
  expect(last.message).toContain("[Getter]");
  expect(last.message).toContain("10 ");
  expect(reloaded).toContainEqual(expect.objectContaining({
    type: "console.warn", message: "first-script", file: expect.stringContaining("diagnostic-fixture.html"), line: 2
  }));
});
