// ESM 只执行一次：先登记常驻声明，再绑定首批实现，最后严格校验每个声明槽。
import "./context-list.ts";
import { bindMemoryInjections } from "../context/memory/injection.ts";
import { bindSkillInjections } from "../context/skills/injection.ts";
import { bindAgentInjections } from "../kernel/agent/prompt/injection.ts";
import { bindAnswerInjections } from "../kernel/agent/answer/injection.ts";
import { registerOutlineInjection } from "../context/wiki/outline/pages.ts";
import { registerWorkSummaryInjections } from "../context/work/injection.ts";
import { registerPeopleContextInjections } from "../context/sources/injection.ts";
import { registerItemsFocusInjection } from "../context/items/injection.ts";
import { registerMetricsFocusInjection } from "../context/metrics/focus-injection.ts";
import { registerCasesFocusInjection } from "../loops/intake/focus-injection.ts";
import { bindRepoLessonsInjection } from "../loops/coding/injection.ts";
import { registerCaseInjections } from "../loops/intake/injection.ts";
import { sealContextBindings } from "../kernel/modules/context-registry.ts";

bindMemoryInjections();
bindSkillInjections();
bindAgentInjections();
bindAnswerInjections();
registerOutlineInjection();
registerWorkSummaryInjections();
registerPeopleContextInjections();
registerItemsFocusInjection();
registerMetricsFocusInjection();
registerCasesFocusInjection();
bindRepoLessonsInjection();
registerCaseInjections();
sealContextBindings();
