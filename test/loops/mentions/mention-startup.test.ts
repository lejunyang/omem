import { rmSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { boot } from "../../../src/main.ts";
import * as http from "../../../src/app/http/server.ts";
import { one } from "../../../src/core/db.ts";
import type { App } from "../../../src/core/app.ts";
import { createRun, getRun, stopWorker } from "../../../src/kernel/agent/run/runs.ts";
import { notify } from "../../../src/kernel/asks/notify.ts";
import { modules, setModulesForTests, syncModules } from "../../../src/kernel/modules/host.ts";
import { getInteraction, recordInteraction } from "../../../src/adapters/channels/lark/messages/lark-send.ts";
import * as watches from "../../../src/loops/intake/listen-items.ts";
import { queueMentions } from "../../../src/loops/mentions/mentions.ts";
import type { MentionChannel } from "../../../src/loops/mentions/channel.ts";
import * as state from "../../../src/loops/mentions/state.ts";
import { testApp, testHome, writeHomeConfig } from "../../helpers.ts";

it("启动先清旧草稿、划定关闭区间，再恢复关注、监听和启动模块；每次只同步一次", async () => {
  const home = testHome({ modules: { disabled: ["lark"] } });
  const app = testApp(home);
  const card = recordInteraction(app, { purpose: "mention-reply", messageId: null, chatId: null, conversationId: null, runId: null, allowed: ["owner"], payload: {} });
  const old = createRun(app, { kind: "mention", title: "旧的待运行分诊", userId: "owner", input: {} });
  const note = notify(app, { title: "旧提醒", body: "示例", replyDraft: "示例草稿", runId: old.id, userId: "owner" }, { push: false });
  app.db.close();
  const realListen = http.startServer;
  const realWatches = watches.migrateItemContexts;
  const sync = vi.spyOn(state, "syncMentionStartup");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("启动夹具不连接外部服务"));
  const attemptedWhileOff = Date.now();
  let off = true;
  const order: string[] = [];
  const observe = (running: App, boundary: string) => {
    order.push(boundary);
    expect(getInteraction(running, card)?.status).toBe("expired");
    const context = JSON.parse(one<{ context: string }>(running.db, "select context from notifications where id=?", note.id)!.context);
    expect(context.replyDraft).toBeUndefined();
    expect(context.quiet).toContain("已关闭");
    if (!off) {
      expect(state.mentionCutoff(running)).toBeGreaterThanOrEqual(attemptedWhileOff);
      const channel = { id: "fixture", messages: () => [], spaceOf: () => "personal" } as unknown as MentionChannel;
      expect(queueMentions(running, channel, { id: "fixture", name: "示例群", kind: "group" },
        [{ id: "during-off", atMs: attemptedWhileOff, sender: "示例", topicId: null }])).toBeNull();
    }
  };
  vi.spyOn(watches, "migrateItemContexts").mockImplementation(running => { observe(running, "关注"); return realWatches(running); });
  vi.spyOn(http, "startServer").mockImplementation((running, opts) => { observe(running, "HTTP"); return realListen(running, opts); });
  setModulesForTests([...modules(), { id: "startprobe", label: "启动校验", start: ({ app: running }) => { observe(running, "渠道启动"); } }]);
  try {
    for (const closed of [true, false]) {
      off = closed;
      order.length = 0;
      sync.mockClear();
      writeHomeConfig(home, { modules: { disabled: ["lark", ...(closed ? ["mentions"] : [])] } });
      const { app: running, server } = await boot(home, { host: "127.0.0.1", port: 0, background: false, quiet: true });
      try {
        expect(order).toEqual(["关注", "HTTP", "渠道启动"]);
        expect(sync).toHaveBeenCalledTimes(1);
        expect(getRun(running, old.id).status).toBe("cancelled");
        expect(fetch).not.toHaveBeenCalled();
      } finally { stopWorker(); await server.close(); running.db.close(); }
    }
  } finally {
    vi.restoreAllMocks();
    setModulesForTests();
    syncModules({});
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
