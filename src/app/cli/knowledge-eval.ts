import { readFileSync } from "node:fs";
import type { Command } from "commander";
import type { App } from "../../core/app.ts";
import { hostAccount } from "../../kernel/identity/space-jobs.ts";
import { cohortRequest, listCohorts, saveCohort } from "../../loops/improve/evals/knowledge/cohorts.ts";
import { labelHistory, listLabels, reviewDraft, reviewRequest, saveDraft, submission } from "../../loops/improve/evals/knowledge/expectations.ts";
import { readReport, reportHistory, runKnowledge, runRequest } from "../../loops/improve/evals/knowledge/reports.ts";
import { importDiagnostics, importRequest } from "../../loops/improve/evals/knowledge/diagnostics.ts";
import { arms } from "../../loops/improve/evals/knowledge/probe.ts";

type Remote = <T>(app: App, method: string, path: string, body?: unknown) => Promise<T | null>;
const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

export function knowledgeCommands(evals: Command, open: () => Promise<App>, remote: Remote) {
  const cmd = evals.command("knowledge").description("独立核实检索依据，固定题组并逐题对照。结果为 JSON");
  const use = async (work: (app: App, user: string) => Promise<unknown>) => {
    const app = await open();
    const data = await work(app, (await hostAccount(app)).userId);
    console.log(JSON.stringify(data, null, 2));
  };
  const post = (path: string, data: unknown, local: (app: App, user: string) => Promise<unknown>) =>
    use(async (app, user) => await remote(app, "POST", "/api/evals/" + path, data) ?? local(app, user));

  cmd.command("import <file>").description("按当前权限和原修订检查本机诊断题包，默认只预览")
    .option("--apply", "只保存诊断草稿，跳过已有预期和修订不符的题")
    .action((file, opts) => {
      const data = importRequest.parse({ pack: read(file), apply: !!opts.apply });
      return post("knowledge/import", data, (app, user) => importDiagnostics(app, user, data));
    });
  cmd.command("labels").description("最新独立预期，指定题号可看修订历史")
    .option("--case <题号>").option("--offset <跳过条数>", "", Number, 0)
    .action(o => use(async (app, user) => o.case ? labelHistory(app, user, o.case) : listLabels(app, user, o.offset)));
  cmd.command("draft <caseId> <file>").description("按 JSON 文件保存这道题的预期草稿")
    .action((id, file) => {
      const d = submission.parse(read(file));
      return post(`cases/${encodeURIComponent(id)}/expectations`, d, (app, user) => saveDraft(app, user, id, d));
    });
  cmd.command("review <revision>").description("核实试跑过的这一版预期，记录依据")
    .requiredOption("--trial <报告编号>").requiredOption("--note <理由>")
    .action((id, o) => {
      const data = reviewRequest.parse(o);
      return post(`expectations/${encodeURIComponent(id)}/review`, data, (app, user) => reviewDraft(app, user, id, data));
    });
  cmd.command("sets").description("列出固定题组及其修订").option("--offset <跳过条数>", "", Number, 0)
    .action(o => use((app, user) => listCohorts(app, user, o.offset)));
  cmd.command("fix <name> <ids...>").description("用已核实的预期修订编号固定一组题")
    .option("--base <上一版题组编号>").option("--holdout", "单独保留，不能与调试题共用对象")
    .action((name, ids, o) => {
      const d = cohortRequest.parse({ name, base: o.base ?? null, purpose: o.holdout ? "holdout" : "debug", revisions: ids });
      return post("cohorts", d, (app, user) => saveCohort(app, user, d));
    });
  cmd.command("run").description("试跑一版预期或评测一个固定题组")
    .option("--revision <预期编号>").option("--cohort <题组编号>")
    .option("--world <冻结库编号>").option("--moment <时点>", "current 或 original，原时点必须有对应冻结库")
    .option("--arm <方法>", arms.join("、")).option("--baseline <报告编号>")
    .action(o => {
      const d = runRequest.parse(o);
      return post("knowledge", d, (app, user) => runKnowledge(app, user, d));
    });
  cmd.command("history <cohort>").description("题组的历史报告").option("--offset <跳过条数>", "", Number, 0)
    .action((id, o) => use((app, user) => reportHistory(app, user, id, o.offset)));
  cmd.command("show <report>").description("报告与逐题得失").option("--baseline <报告编号>")
    .action((id, o) => use((app, user) => readReport(app, user, id, o.baseline)));
}
