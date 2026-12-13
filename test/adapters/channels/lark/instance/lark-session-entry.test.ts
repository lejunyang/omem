import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

function sessionRegistrations(entry: string) {
  const script = `await import(${JSON.stringify(entry)});
    const { registeredExtensions } = await import("./src/kernel/modules/extension-points.ts");
    console.log(JSON.stringify(["guestPolicy", "knowledgeReads", "threadContext"].map(point =>
      registeredExtensions(point).map(({ module }) => module))));`;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", windowsHide: true }));
}

it("飞书实例可作为原生入口独立加载", () => {
  const script = 'const { larkChannelInstance } = await import("./src/adapters/channels/lark/channel/instance.ts"); console.log(typeof larkChannelInstance);';
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", windowsHide: true }).trim()).toBe("function");
});

it("单独加载会话实现不登记会话扩展", () => {
  expect(sessionRegistrations("./src/adapters/channels/lark/channel/thread.ts")).toEqual([[], [], []]);
});

it("单独加载飞书 hooks 入口登记三项会话扩展", () => {
  expect(sessionRegistrations("./src/adapters/channels/lark/hooks/index.ts")).toEqual([["lark"], ["lark"], ["lark"]]);
});
