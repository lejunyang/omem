import { createRun } from "../../kernel/agent/run/runs.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { superviseJobs } from "./module.ts";

superviseJobs.queueBrief = app => {
  const { userId, spaceId } = hostAccount(app);
  createRun(app, { kind: "brief", userId, spaceId, title: "简报" });
};
