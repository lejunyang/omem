import { studyStats } from "../cards.ts";
import { feedGoal, learningTick, tutor } from "../jobs/cards.ts";
import { registerLearningRoutes } from "../http/cards.ts";
import { bound } from "./bound.ts";

bound.learningTick = learningTick;
bound.tutor = tutor;
bound.feedGoal = feedGoal;
bound.registerLearningRoutes = registerLearningRoutes;
bound.studySummary = (app, userId) => studyStats(app, { userId });
