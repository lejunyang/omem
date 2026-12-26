import { afterEach, expect, it, vi } from "vitest";
import { scheduleIngest } from "../../../../src/kernel/agent/jobs.ts";
import { __testHandlers, getRun } from "../../../../src/kernel/agent/run/runs.ts";
import * as runner from "../../../../src/kernel/agent/run/runner.ts";
import * as guests from "../../../../src/adapters/channels/lark/bot/lark-guest.ts";
import { upsertSource } from "../../../../src/context/sources/store.ts";
import { syncModules } from "../../../../src/kernel/modules/host.ts";
import { guestPolicyHandlers } from "../../../../src/kernel/channels/points.ts";
import { testApp, testHome, testLarkConfig } from "../../../helpers.ts";

const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => { apps.splice(0).forEach(app => app.db.close()); vi.restoreAllMocks(); syncModules({ modules: { disabled: [] } }); });
afterEach(() => new Promise<void>(resolve => setImmediate(resolve)));

it.each([false, true, null, "unreadable", "disabled"] as const)("本人在群状态 %s 经 ingest 原有三态判断", async state => {
  const app = await testApp(await testHome({ modules: { disabled: state === "disabled" ? ["lark"] : [] } })); apps.push(app);
  testLarkConfig(app).ownerOpenId = "ou_primary";
  const source = await upsertSource(app, { spaceId: "personal", kind: "chat", uri: "lark:oc_example", title: "项目 A 群", text: "小王：部署需要复查。" });
  const job = (await scheduleIngest(app, "personal", [source.id]))!;
  const known = vi.spyOn(guests, "ownerInChatKnown");
  if (state === "unreadable") known.mockRejectedValue(new Error("群成员读不到"));
  else known.mockResolvedValue(state === "disabled" ? false : state);
  const model = vi.spyOn(runner, "runRole").mockResolvedValue({ text: "整理完成。", profileId: "fake", ai: { profile: "fake" } } as Awaited<ReturnType<typeof runner.runRole>>);
  await expect(__testHandlers.get("ingest")!({ app, run: await getRun(app, job.id), signal: new AbortController().signal, event() {}, output() {} })).resolves.toBeDefined();
  expect(model).toHaveBeenCalled();
  const task = model.mock.calls[0][1].task;
  const outside = `本人不在这些群里（机器人被拉进去的）：${source.id}「项目 A 群」。这里是别人的事：不建本人的事项、不通知本人，除非有人点名找本人；别人 @ 机器人问的事机器人已经回答，不用接着查。`;
  if (state === false) expect(task).toContain(outside);
  else expect(task).not.toContain("本人不在这些群里");
  if (state === "disabled") { expect(guestPolicyHandlers()).toEqual([]); expect(known).not.toHaveBeenCalled(); }
  else expect(known).toHaveBeenCalledExactlyOnceWith(app, "oc_example");
});
