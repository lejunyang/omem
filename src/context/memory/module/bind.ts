import { createRun } from "../../../kernel/agent/run/runs.ts";
import { hostAccount } from "../../../kernel/identity/space-jobs.ts";
import { scheduleMemoryOrganize, scheduleMemoryReview } from "../jobs/review.ts";
import { bound } from "./bound.ts";

bound.scheduleMemoryReview = scheduleMemoryReview;
bound.scheduleMemoryOrganize = scheduleMemoryOrganize;
bound.scheduleDream = async app => {
  const { userId, spaceId } = await hostAccount(app);
  return createRun(app, { kind: "dream", userId, spaceId, title: "整理记忆与页面" });
};
