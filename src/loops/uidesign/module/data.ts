// The design module's instance settings, tables in a pull and command-line commands.
import type { ModuleManifest } from "../../../kernel/modules/manifest.ts";
import { z } from "zod";

/** Instance settings: check changed interface lines at hand-in and compare migrated prototypes. */
export const config = {
  schema: z.object({
    lintOnFinish: z.boolean().default(true),
    compareOnMigrated: z.boolean().default(true),
  }),
  section: "assistant",
} satisfies NonNullable<ModuleManifest["config"]>;

export const data: Partial<ModuleManifest> = {
  config,
  cli(program, open) {
    program.command("uidesign").description("界面设计规范")
      .command("lint [paths...]")
      .description("用本机的设计规范检查源码，不需要 Agent 运行")
      .option("--spec <name>", "规范名（与 --space 二选一）")
      .option("--space <id>", "使用这个空间的规范（与 --spec 二选一）")
      .option("--dir <dir>", "要检查的目录，默认当前目录；paths 相对于该目录")
      .option("--base <ref>", "只检查相对这个提交或分支改动的行")
      .option("--json", "输出 JSON")
      .option("--max-warnings <n>", "提醒超过 n 条时退出码为 1")
      .exitOverride((err) => { if (err.exitCode !== 0) process.exit(2); })
      .action(async (paths: string[], opts) => {
        const app = await open();
        const home = app.home;
        app.db.close();
        const { runLintCli } = await import("../lint-cli.ts");
        const result = await runLintCli(home, { ...opts, paths });
        if (result.exitCode === 2) console.error(result.stderr);
        else console.log(result.stdout);
        process.exitCode = result.exitCode;
      });
  },
  pull: {
    tables: [
      // Briefs: the designer's latest answer wins.
      { name: "uidesign_briefs", key: ["id"], newer: "updated_at" },
      // Checks are written once; a finding's latest status wins.
      { name: "uidesign_checks", key: ["id"] },
      { name: "uidesign_findings", key: ["id"], newer: "updated_at" },
      // The workspace, preview and session belong to the device running the prototyper.
      { name: "uidesign_protos", key: ["id"], newer: "updated_at", local: ["holder_run_id", "preview_id", "session_id"] },
      { name: "uidesign_proto_versions", key: ["id"], newer: "updated_at" },
      { name: "uidesign_comments", key: ["id"], newer: "updated_at" },
      // Node pairs between a baseline and a page: the latest edit wins.
      { name: "uidesign_pairs", key: ["id"], newer: "updated_at" },
    ],
    device: ["uidesign_spec_proposals", "uidesign_figma_plugins"],
  },
};
