import { extend } from "../../../kernel/modules/extension-points.ts";

// 这两步属于普通事项，实现在旧的流程目录中，不随流程模块关停。
// App 组装加载绑定；只有巡检调用时才加载具体实现。
extend("items", "workHeartbeat", { phase: "commit-claim", consumer: "commit-claim", async run(app) {
  await (await import("../commits.ts")).checkUnclaimedCommits(app);
} });
extend("items", "workHeartbeat", { phase: "item-follow", consumer: "item-follow", async run(app, at) {
  await (await import("../follow/index.ts")).followContexts(app, at);
} });
