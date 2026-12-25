/**
 * 交给 Agent 的一件事下面有哪些运行，按 `runs.input` 的 `agentWorkId` 找（清理会话、督办、进展卡片）。以前没有索引，
 * 每查一次就把整张运行表的输入都解析一遍，在主线程上。
 */
export const v328: readonly string[] = [
  `create index runs_agent_work on runs(json_extract(input, '$.agentWorkId')) where json_extract(input, '$.agentWorkId') is not null;`,
];
