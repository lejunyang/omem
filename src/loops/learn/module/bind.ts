import { studyStats } from "../cards.ts";
import { learningTick } from "../jobs/cards.ts";
import { bound } from "./bound.ts";

bound.learningTick = learningTick;
bound.studySummary = (app, userId) => studyStats(app, { userId });
