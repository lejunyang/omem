import { get } from "../../../api";
import type { AnswerLists } from "./answers";

let cached: Promise<AnswerLists> | null = null;
/** 两张清单，几处下拉共用一份；`fresh`：刚改过，重新取。 */
export function answerLists(fresh = false) {
  if (fresh || !cached) cached = get<AnswerLists>("/api/answers").catch((e) => {
    cached = null;
    throw e;
  });
  return cached;
}

type Picked = { template?: string; docTemplate?: string };
let asking: Promise<Map<string, Picked>> | null = null;
/** 每份 Agent 档案选的消息模板和文档模板；一页上几处同时要时只问一次。 */
export function profileTemplates() {
  asking ??= get<({ name: string } & Picked)[]>("/api/agents")
    .then((list) => new Map(list.map((s) => [s.name, s])))
    .finally(() => (asking = null));
  return asking;
}
