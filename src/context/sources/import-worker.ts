import { dbAfter } from "../../core/db.ts";
import { App } from "../../core/app.ts";
import type { Config } from "../../core/config.ts";
import { openDatabase } from "../../kernel/db/database.ts";
import { disableGitFsmonitor } from "../../core/git.ts";
import { importDirectoryLocally, syncDirectoryLocally, type ImportReport } from "./import.ts";
import type { ImportJob, ImportMessage } from "./import-process.ts";

import type { FileParsers } from "../../kernel/modules/plugins/catalog/formats.ts";

type Start = { home: string; config: Config; job: ImportJob; list: FileParsers["list"] };
type Answer = { result: unknown } | { error: string };
let receive: ((reply: Answer) => void) | undefined;
let resume: (() => void) | undefined;
let started = false;
const send = (m: ImportMessage) => process.send?.(m);
process.on("disconnect", () => process.exit(0));
process.on("message", (m: Start & { continue?: boolean; parsed?: Answer }) => {
  if (m.parsed) { receive?.(m.parsed); receive = undefined; return; }
  if (m.continue) { resume?.(); resume = undefined; return; }
  if (started) return;
  started = true;
  void dbAfter(() => run(m));
});

async function run(m: Start) {
  let app: App | undefined;
  let result: ImportReport | undefined;
  let error: string | undefined;
  try {
    disableGitFsmonitor();
    // Its own connection to the service's database (the SQLite file, or a PostgreSQL connection).
    app = new App(m.home, m.config, await openDatabase(m.home, m.config, "worker"));
    app.events.on("event", (event) => send({ event }));
    const progress = (done: number, total: number) => new Promise<void>((resolve) => {
      resume = resolve;
      send({ progress: { done, total } });
    });
    // What only the service has: the plugins. One question at a time.
    const askService = <T>(question: ImportMessage) => new Promise<T>((resolve, reject) => {
      receive = reply => "error" in reply ? reject(new Error(reply.error)) : resolve(reply.result as T);
      send(question);
    });
    const parsers: FileParsers = { list: m.list, parse: (key, input) => askService({ parse: { key, input } }) };
    result = m.job.kind === "sync"
      ? await syncDirectoryLocally(app, m.job.spaceId, parsers, progress)
      : await importDirectoryLocally(app, m.job.spaceId, m.job.dir, parsers, (source) => askService({ bring: source }), progress);
  } catch (e) {
    error = (e as Error).message;
  } finally {
    app?.db.close();
  }
  process.send?.(error !== undefined ? { error } : { result }, undefined, undefined, () => process.exit(error !== undefined ? 1 : 0));
}
