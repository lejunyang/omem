import { coreRoleNames } from "../agent/role-catalog.ts";
import type { ModelTask } from "./manifest.ts";
import { modules, onModuleSync } from "./sync.ts";

const coreTasks: readonly ModelTask[] = [
  { id: "ask", label: "对话问答", lane: "P0" },
  { id: "front", label: "对话前台", lane: "P0" },
  { id: "agent", label: "即时请教", lane: "P0" },
  { id: "agent:researcher", label: "手动研究", lane: "P0" },
  { id: "peer-work:assistant", label: "设备间交办", lane: "P0" },
  { id: "work-supplement", label: "交办补充说明", lane: "P0", onNoJudge: "run" },
  { id: "tab-plan", label: "整理标签页", lane: "P0" },
  { id: "pair-scout:pair-scout", label: "对话陪练帮查", lane: "P0" },
  { id: "pair-check:pair-checker", label: "对话陪练核对", lane: "P0" },
  { id: "pair-watch:pair-watcher", label: "对话陪练看进展", lane: "P0" },
  { id: "pair-second:assistant", label: "对话陪练第二答", lane: "P0" },
  { id: "pair-followup:assistant", label: "对话陪练修订", lane: "P0" },
  { id: "archive-rule-draft:archive-rule-writer", label: "起草归档规则", lane: "P0" },
  { id: "ai-policy-draft:ai-policy-writer", label: "起草选型规则", lane: "P0" },
  { id: "choose-ai", label: "选择后端", lane: "P0", onNoJudge: "run" },
  { id: "fallback-order", label: "备用后端排序", lane: "P0", onNoJudge: "run" },
  { id: "route", label: "模型组选型", lane: "P0", onNoJudge: "run" },
  { id: "output-check", label: "输出检查", lane: "P0" },
  { id: "output-check-try", label: "试一下输出检查", lane: "P0", replayOf: "output-check" },
  { id: "model-test", label: "模型试调", lane: "P0" },
  { id: "decision-test", label: "决策模型试调", lane: "P0" },
  { id: "decision-replay", label: "重跑决策", lane: "P0" },
  { id: "ask:assistant", label: "后台对话跟进", lane: "P1", onNoJudge: "run" },
  { id: "notify-known", label: "后台通知要不要推给你", lane: "P1", onNoJudge: "run" },
  { id: "notify-known-replay", label: "后台通知要不要推给你（回放）", lane: "P3" },
  { id: "notify-ignore", label: "通知忽略判断", lane: "P1" },
  { id: "agent:assistant", label: "后台助手任务", lane: "P2" },
  { id: "notify-learn", label: "学习通知偏好", lane: "P2" },
  { id: "ingest-precheck", label: "群里的新消息要不要细读", lane: "P2", onNoJudge: "hold" },
  { id: "ingest-precheck-replay", label: "群里的新消息要不要细读（回放）", lane: "P3" },
  { id: "ingest-kind", label: "要细读的这批主要说什么", lane: "P2", onNoJudge: "run" },
  { id: "ingest-kind-replay", label: "要细读的这批主要说什么（回放）", lane: "P3" },
  { id: "doc-homing", label: "文档要不要移到团队空间", lane: "P2", onNoJudge: "run" },
  { id: "capture-screen", label: "采集筛选（一句话规则）", lane: "P2", onNoJudge: "hold" },
  { id: "capture-screen-try", label: "试一条一句话规则", lane: "P0", replayOf: "capture-screen" },
  { id: "ingest-condition", label: "精读临时条件", lane: "P2", onNoJudge: "run" },
  { id: "ingest:ingest", label: "新增材料精读", lane: "P2" },
  { id: "ingest-shadow:ingest", label: "新增材料对照精读", lane: "P2" },
  { id: "archive:archivist", label: "自动归档", lane: "P2" },
  { id: "note-review:note-reviewer", label: "标注复核", lane: "P2" },
  { id: "thread-summary:summarizer", label: "会话摘要", lane: "P2" },
  { id: "heartbeat", label: "要不要起一次巡检（旧记录）", lane: "P2" },
  { id: "heartbeat-precheck", label: "要不要起一次巡检", lane: "P2", onNoJudge: "hold" },
  { id: "heartbeat-precheck-replay", label: "要不要起一次巡检（回放）", lane: "P3" },
  { id: "heartbeat:heartbeat", label: "心跳巡检", lane: "P2", onNoJudge: "hold" },
  { id: "triage:triager", label: "存量材料分级", lane: "P3" },
  { id: "digest:distiller", label: "存量材料精读", lane: "P3" },
  { id: "quality-audit:wiki-checker", label: "每晚抽检", lane: "P3" },
  { id: "wiki-exam", label: "发布前考页面", lane: "P3" },
  { id: "asks-backfill:asks-writer", label: "问法补写", lane: "P3" },
  { id: "reply-outcome", label: "回答结果判断", lane: "P3", onNoJudge: "hold" },
  { id: "outcome-review:outcome-reviewer", label: "回答结果回扫", lane: "P3" },
  { id: "embed", label: "生成向量" },
  { id: "rerank", label: "检索重排" },
  { id: "image", label: "生成图片" },
  { id: "voice", label: "语音转写" },
  { id: "injection-guard", label: "注入检测" },
];

const tasks = new Map<string, ModelTask>();
onModuleSync(() => {
  const all = modules();
  const roles = [...coreRoleNames, ...all.flatMap(m => m.roles?.map(r => r.name) ?? [])];
  tasks.clear();
  for (const task of [...coreTasks, ...all.flatMap(m => m.modelTasks?.(roles) ?? [])]) {
    if (tasks.has(task.id)) throw new Error(`模型任务 ${task.id} 登记了两次`);
    tasks.set(task.id, task);
  }
});

export const modelTask = (id: string) => tasks.get(id);
/** 经过轻判的任务：决策模型分级的路线只对它们有意义。 */
export const judgedTasks = () => [...tasks.values()].filter(t => t.onNoJudge).map(({ id, label }) => ({ id, label }));

/** 同名的轻判和 Agent 是两项任务。按运行种类汇总时用 Agent 的登记名。 */
export function runTaskLabel(kind: string) {
  const roles = [...tasks.values()].filter(t => t.id.startsWith(`${kind}:`));
  if (roles.length === 1) return roles[0].label;
  return tasks.get(`${kind}:${kind}`)?.label ?? (roles.length ? undefined : tasks.get(kind)?.label);
}
