import { createRun, listRuns } from "../../../kernel/agent/run/runs.ts";
import { hostAccount, isHostJob } from "../../../kernel/identity/space-jobs.ts";
import { bound } from "./bound.ts";

bound.queueWorkState = app => {
  const { userId, spaceId } = hostAccount(app);
  if (["running", "queued"].some(status => listRuns(app, { kind: "work-state", status, spaceId }).some(r => isHostJob(app, r)))) return;
  createRun(app, { kind: "work-state", userId, spaceId, title: "整理工作近况与人物卡" });
};
