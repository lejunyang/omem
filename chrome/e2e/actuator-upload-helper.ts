import { createActuatorService, type ActuatorGate } from "../src/background/actuator/actuator-service.ts";
import type { TaskControl } from "../src/background/bridge/bridge-client.ts";
import type { ActuatorStep, BrowserTask } from "../src/shared/bridge/bridge-protocol.ts";
import type { UploadFileSource } from "../src/shared/actuator/upload-files.ts";

/** 只供 e2e 临时打包，发布构建不带它。上传来源和网络闸是假实现，页面执行链用真实代码。 */
const gate: ActuatorGate = { prepare: async () => {}, suspend: async () => {}, finish: async () => {}, settle: async () => {}, assert: () => {}, receipts: () => [], blocked: () => [], observed: () => true };
const source: UploadFileSource = async (_task, step) => step.files!.map(f => ({ name: f.name ?? "sample.txt", type: "text/plain", bytes: new TextEncoder().encode("sample-file-content").buffer }));
const service = createActuatorService(gate, source);
(globalThis as typeof globalThis & { __omemUploadTest: (tabId: number, steps: ActuatorStep[]) => Promise<unknown> }).__omemUploadTest = async (tabId, steps) => {
  const task: BrowserTask = { kind: "act", taskId: crypto.randomUUID(), runId: "upload-test", tabId, expiresAt: Date.now() + 30_000, args: { origin: "https://shop.example.test", steps } };
  const state: TaskControl["state"] = { taskId: task.taskId, runId: task.runId, kind: "act", phase: "running", index: 0, steps, results: [] };
  const control: TaskControl = { state, signal: new AbortController().signal, checkpoint: async () => {}, update: async patch => { Object.assign(state, patch); } };
  return service.execute(task, control);
};
