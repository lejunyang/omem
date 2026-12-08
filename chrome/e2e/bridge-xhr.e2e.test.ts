import { test } from "vitest";
import { commands } from "vitest/browser";
declare module "vitest/browser" { interface BrowserCommands { runBridgeXhr(mode: "responses" | "unsupported" | "timeout" | "abort" | "upload"): Promise<void> } }
test("任务异步 XHR 保留响应类型、响应头、状态、下载事件与页面凭据，并可复用实例", () => commands.runBridgeXhr("responses"));
test("任务 XHR 无法保留的语义在发送前明确拒绝", () => commands.runBridgeXhr("unsupported"));
test("任务里的上传：XHR 补发 upload 进度、fetch FormData、带文件的原生表单都经判定后发出，判定只看到文件摘要", () => commands.runBridgeXhr("upload"));
test("任务 XHR 的 timeout 事件与任务失败保持一致", () => commands.runBridgeXhr("timeout"));
test("任务 XHR 在响应头阶段 abort，停止读取并交回任务失败", () => commands.runBridgeXhr("abort"));
