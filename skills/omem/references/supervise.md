# 长任务跟进

- `start_long_task(goal, space?, ai?, budget?, notifications?)` 为本人开一个工作话题，让助手起草任务书。保留本人的原目标、范围和约束。本人点名跟进的 AI 时传 `ai: { profile, model?, effort? }`。可用 `budget` 设置总小时数（`hours`）、工作轮数（`codeRounds`）或每天叫醒次数（`dailyWakes`），本人在飞书私聊里有这件任务的一张进度卡，进展只改这张卡；`notifications` 决定什么时候另发一条：`milestones`（开始跟进和做完）、`owner`（卡住或有事要本人定），默认都开，没有定时摘要。省略 `space` 时用当前空间。返回长任务编号和工作会话。
- `long_task_status(task_id?)` 查目标、状态、当前 AI、预算和最近进展。在长任务自己的话题里可省略编号。在其他对话里传创建时返回的编号。规则“为成员做”时，发起人和成员都要能看这项长任务及其关联事项。
- `message_supervisor(text, task_id?)` 把本人新交代的原话记进那件任务的补充。在其他会话里必须指定编号。
- `supervise_report` 由助手每轮提交。写明所在阶段、对照任务书的进展、决定及依据、采取的行动和需要本人决定的问题。只有跟进角色能交报告。
- `record_follow_trial(run, object, check, result, summary, direction?)` 只给跟进研究的助手用。它把本长任务里派出、已经结束的运行记成研究的试验，比如补跑或计划外的真实项目。先读运行报告核实结果，`summary` 写条件、命令、期望和实际、关键输出。这一轮小结已写完，或正在写但已读过记录时，宿主会重开小结，由它归并成发现。一次运行只记一次。

研究、大型交办和多 Agent 工作由宿主按设置自动挂接。首轮报告在 `brief` 中交完成条件、范围、不做的事与约束，原始目标由宿主保存，默认必问清单继续有效。自动挂接的首版任务书直接生效，之后要改交提案。主动使用 `start_long_task` 时仍等本人确认任务书。

## 跟进一件长任务
<!-- tools: start_long_task message_supervisor long_task_status -->

本人明确要求“盯着把这件事做完”或用指定模型跟进时，用 `start_long_task` 传本人的原目标；点名跟进的 AI 时一并传入。回复任务编号和工作话题。本人问进展时用 `long_task_status`；在别的会话补充要求时，用 `message_supervisor` 把原话交给那件长任务。同一目标已在跟进时沿用原任务。
