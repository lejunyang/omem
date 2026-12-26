import { seqSome } from "../../../core/seq.ts";
import { createRun, listRuns } from "../../../kernel/agent/run/runs.ts";
import { hostAccount, isHostJob } from "../../../kernel/identity/space-jobs.ts";
import { bound } from "./bound.ts";

bound.queueWorkState = async app => {
  const { userId, spaceId } = await hostAccount(app);
  if (await seqSome(["running", "queued"], async status => seqSome(await listRuns(app, { kind: "work-state", status, spaceId }), r => isHostJob(app, r)))) return;
  await createRun(app, { kind: "work-state", userId, spaceId, title: "整理工作近况与人物卡" });
};
