/**
 * Demo data for 发出前检查 (docs/v2/kernel/output-check.md), made up: a document template the owner wrote, which
 * outputs use it, one run where several texts were looked over (each with its own end), a month of counts for
 * 数据, and a stand-in for the decision model so 试一试 answers. scripts/doc-screens.ts calls it before its shots.
 */
import type { App } from "../src/core/app.ts";
import { run } from "../src/core/db.ts";
import { newId } from "../src/core/util.ts";
import { setKey } from "../src/kernel/agent/ai/ai-keys.ts";
import type { Outcome } from "../src/kernel/agent/answer/check/store.ts";
import { saveAnswer } from "../src/kernel/agent/answer/files.ts";
import { addRunEvent, createRun, setRunOutput } from "../src/kernel/agent/run/runs.ts";
import { setDecisionFetchForTests } from "../src/kernel/asks/decision.ts";

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
type Check = {
  run_id: string; at: string; output: string; target?: string; template: string; audience?: string; mode?: "note" | "revise"; text: string;
  problems?: { rule: string; text: string; words?: string[] }[]; answers?: { ask: string; said: string; sure: number; failed: boolean }[];
  revised?: string; revisedProblems?: { rule: string; text: string; words?: string[] }[]; outcome: Outcome; ms: number; preferred?: "original" | "revised";
};
async function add(app: App, c: Check) {
  await run(app.db, "insert into output_checks(id,run_id,at,output,target,template,audience,mode,text,problems,answers,revised,revised_problems,outcome,ms,preferred) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    newId("oc"), c.run_id, c.at, c.output, c.target ?? "", c.template, c.audience ?? null, c.mode ?? "revise", c.text, JSON.stringify(c.problems ?? []), JSON.stringify(c.answers ?? []),
    c.revised ?? null, c.revised === undefined ? null : JSON.stringify(c.revisedProblems ?? []), c.outcome, c.ms, c.preferred ?? null);
}

/** Answers like the decision model would: technical words count against a text, everything else passes. */
function answerDecisions() {
  type Question = { type: string; name: string; instructions: string; choices?: { value: string; description: string }[] };
  setDecisionFetchForTests((async (_url: string, init: RequestInit) => {
    const { input, questions } = JSON.parse(String(init.body)) as { input: unknown; questions: Question[] };
    const text = JSON.stringify(input), dense = (text.match(/[A-Za-z]+(?:_[A-Za-z]+)+|接口|错误码|字段|状态机|超时率/g) ?? []).length > 2;
    await new Promise((done) => setTimeout(done, 420));
    return new Response(JSON.stringify({ answers: questions.map((q) => {
      if (!q.choices) return { type: "predicate", name: q.name, probability: 0.2 };
      const choice = q.choices.some((c) => c.value === "na") && /下单转化|日活/.test(text) ? "na" : dense ? "no" : "yes";
      const sure = 0.66 + ([...q.choices.map((c) => c.description).join("")].reduce((n, c) => n + c.codePointAt(0)!, 0) % 30) / 100;
      const others = q.choices.filter((c) => c.value !== choice);
      return { type: "choice", name: q.name, choice, probabilities: [{ value: choice, probability: sure }, ...others.map((c) => ({ value: c.value, probability: (1 - sure) / others.length }))] };
    }) }));
  }) as unknown as typeof fetch);
}

const ALERT_BEFORE = `【排查结论】14:05 触发退款接口错误率报警，错误码 PAY_TIMEOUT，共 37 次，本轮核验均已自动重试成功，14:20 后指标回落。

支付通道超时了 15 分钟，RefundService 的重试任务已经把这些单补上。

- 影响时间：14:05–14:20
- 不用处理`;
const ALERT_AFTER = `37 笔退款晚到账，14:20 已经恢复，不用处理。

支付通道超时了 15 分钟，这些退款系统已经自动补上，用户不用重新申请。

- 影响时间：14:05–14:20
- 不用处理`;
const DOC_BEFORE = `## 本周重点

项目 A 的退款改造按计划推进，本周完成了接口联调和部分测试工作。

## 问题

1. 优惠分摊
2. 对账口径

## 下周

继续推进上线准备。`;
const DOC_AFTER = `## 本周重点

退款改造周四能上线，只差财务确认对账口径，由小林周三前拿到答复。

## 问题

1. 优惠分摊：满减券退一件时少退 1 分钱，老问题，已经修好，周二回归。
2. 对账口径：财务按支付日统计，我们按退款日，两边每天差 20 单左右，要财务选一个。

## 下周

继续推进上线准备。`;

/** Returns the run whose page shows the looked-over texts. */
export async function seedOutputChecks(app: App): Promise<string> {
  saveAnswer(app, "templates", "weekly", {
    name: "周报", description: "每周五发给大家看的进展", for: "document", first: "本周最要紧的结论", limits: { first: 40 }, check: "revise",
    checks: [
      { ask: "每个问题都写清楚了吗", yes: "写了是什么、是不是老问题、要不要关注", no: "只有名字或数字", na: "这段在写业务指标，不是在讲问题" },
      "数字和图表都是这周的吗",
    ],
    body: "1. 先写本周最要紧的结论，再写依据。\n2. 问题一条一条写：是什么、是不是老问题、要谁做什么。\n3. 下周只写会变的安排。\n\n### 改写前后\n\n改前：退款改造按计划推进，完成了接口联调。\n改后：退款改造周四上线，只差财务确认对账口径。",
  });
  app.config.answers.outputs = { ...app.config.answers.outputs, "lark-doc": { template: "weekly" }, "work-file": { template: "weekly", mode: "note" } };
  app.config.ai.providers.push({ id: "demo-check", name: "示例决策", kind: "openai", baseUrl: "https://api.example.com/v1", backends: [] });
  setKey(app.home, "demo-check", "demo-key-not-a-secret");
  app.config.ai.decision = { ...app.config.ai.decision, provider: "demo-check", model: "demo-judge-mini" };
  answerDecisions();

  const finish = (id: string, at: string) => run(app.db, "update runs set status = 'done', created_at = ?, started_at = ?, finished_at = ? where id = ?", at, at, at, id);
  const main = await createRun(app, { userId: "owner", kind: "agent", spaceId: "shop", title: "退款接口报警：查影响，更新值班记录" });
  await setRunOutput(app, main.id, { answer: "37 笔退款晚到账，14:20 已经恢复，不用处理。值班记录和周报都更新了。", answerStyle: { template: "alert", audiences: ["product-ops"], document: "weekly" } });
  await addRunEvent(app, main.id, "status", { text: "回答方式：报警通报（规则「报警值班」）、写给产品运营（群里说话的人）；写文档按周报" });
  await finish(main.id, ago(2));
  const clear = "不读代码的人读得懂全文吗", needed = "第一句说了要不要处理吗", tidy = "没写自己怎么查的，也没写免责的话吗";
  const readable = `${clear}：没做到，现在是“充满接口、错误码、统计口径、日志这类排查细节”，要写成“讲的是用户遇到了什么、谁去处理”`;
  await add(app, {
    run_id: main.id, at: ago(2.05), output: "lark-message", target: "oc_demo_duty", template: "alert", audience: "product-ops", text: ALERT_BEFORE,
    problems: [
      { rule: "question", text: `${needed}：没做到，现在是“没说：只有现象、失败率或数据”，要写成“说了：要谁处理、不用处理，或者已经恢复”` },
      { rule: "question", text: `${tidy}：没做到，现在是“写了查了几轮、核验了哪些数据，或者“不代表”“不排除”这类免责的话”，要写成“只讲结果、原因和要做的事”` },
    ],
    answers: [{ ask: needed, said: "没做到", sure: 0.94, failed: true }, { ask: tidy, said: "没做到", sure: 0.91, failed: true }, { ask: clear, said: "没做到", sure: 0.61, failed: false }],
    revised: ALERT_AFTER, outcome: "revised", ms: 9400, preferred: "revised",
  });
  await add(app, {
    run_id: main.id, at: ago(2.04), output: "lark-doc", target: "https://tenant.larkoffice.com/docx/DemoWeeklyReportOfTheRefundProject#append", template: "weekly", audience: "product-ops", text: DOC_BEFORE,
    problems: [{ rule: "question", text: "每个问题都写清楚了吗：没做到，现在是“只有名字或数字”，要写成“写了是什么、是不是老问题、要不要关注”" }],
    answers: [{ ask: "每个问题都写清楚了吗", said: "没做到", sure: 0.97, failed: true }],
    revised: DOC_AFTER, revisedProblems: [{ rule: "facts", text: "多出了原来没有、也没查到过的：20 单", words: ["20 单"] }], outcome: "revised", ms: 21_300,
  });
  await add(app, {
    run_id: main.id, at: ago(2.03), output: "notify", target: "it_demo", template: "alert", audience: "dev", mode: "note", text: "退款接口报警已经恢复\n\n14:05 到 14:20 有 37 笔退款晚到账，系统已经补上。支付通道那边确认是机房切换引起的，今天不会再切，明天上午还有一次，到时候值班的人留意一下同样的报警。",
    problems: [{ rule: "question", text: "正文里只写要紧的吗：没做到，现在是“堆了好几处接口名、实例、错误码、失败率这些排查细节”，要写成“讲谁受影响、为什么、要谁做什么”" }], answers: [{ ask: needed, said: "做到", sure: 0.93, failed: false }, { ask: "正文里只写要紧的吗", said: "没做到", sure: 0.74, failed: true }], outcome: "noted", ms: 700,
  });
  await add(app, {
    run_id: main.id, at: ago(2.02), output: "lark-message", target: "oc_demo_product", template: "alert", audience: "product-ops",
    text: "今天下午 RefundService 报了一阵错，已经恢复，用户那边不用处理，影响的单子还在统计，稍后补一个准确的数字给大家。",
    problems: [{ rule: "question", text: readable }], answers: [{ ask: needed, said: "做到", sure: 0.88, failed: false }, { ask: clear, said: "没做到", sure: 0.86, failed: true }],
    revised: "今天下午退款报了一阵错，影响了 42 位用户，已经恢复，用户那边不用处理，影响的单子还在统计，稍后补一个准确的数字给大家。",
    revisedProblems: [{ rule: "facts", text: "多出了原来没有、也没查到过的：42 位", words: ["42 位"] }], outcome: "original", ms: 12_800,
  });
  await add(app, {
    run_id: main.id, at: ago(2.01), output: "answer", template: "alert", audience: "product-ops", text: "37 笔退款晚到账，14:20 已经恢复，不用处理。值班记录和周报都更新了，支付通道明天上午还会切一次机房，到时候再看。",
    answers: [{ ask: needed, said: "做到", sure: 0.96, failed: false }, { ask: clear, said: "做到", sure: 0.83, failed: false }], outcome: "passed", ms: 600,
  });

  // A month of counts: which output, by which template, how each ended.
  const month = await createRun(app, { userId: "owner", kind: "agent", spaceId: "shop", title: "报警值班" });
  await finish(month.id, ago(30));
  const bad = [{ rule: "question", text: "第一句说了要不要处理吗：没做到" }];
  for (const [output, template, ends] of [
    ["lark-message", "alert", { passed: 41, revised: 14, still: 3, original: 2 }],
    ["lark-message", "release-watch", { passed: 22, revised: 5 }],
    ["lark-doc", "weekly", { passed: 9, revised: 6, still: 2, lost: 1 }],
    ["notify", "alert", { passed: 17, noted: 6 }],
    ["work-file", "weekly", { passed: 12, noted: 5 }],
    ["answer", "alert", { passed: 26, revised: 7, original: 1 }],
  ] as const) {
    let i = 0;
    for (const [end, n] of Object.entries(ends)) for (let k = 0; k < n; k++) await add(app, {
      run_id: month.id, at: ago(6 + (i++ * 37) % 640), output, template, text: "示例", mode: end === "noted" ? "note" : "revise",
      ...(end === "passed" ? {} : { problems: bad }), ...(["revised", "still", "original"].includes(end) ? { revised: "示例", revisedProblems: end === "revised" ? [] : bad } : {}),
      outcome: end === "still" ? "revised" : end as Outcome, ms: ["passed", "noted"].includes(end) ? 480 + (k * 53) % 400 : (output === "lark-doc" ? 19_000 : 8000) + (k * 711) % 6000,
    });
  }
  return main.id;
}
