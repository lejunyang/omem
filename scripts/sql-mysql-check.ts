import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, unlinkSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { copyTemplate, freeLoopbackPort, ownServer } from "./sql-temp-server.ts";

interface MysqlTools { mysqld: string; mysql: string; mysqladmin: string }
export function findMysql(env: NodeJS.ProcessEnv = process.env): MysqlTools | undefined {
  const dirs = [env.OMEM_MYSQL_BIN, ...(env.PATH ?? "").split(delimiter)].filter(Boolean) as string[];
  const find = (name: string) => dirs.map(dir => join(dir, name + (process.platform === "win32" ? ".exe" : ""))).find(existsSync);
  const mysqld = find("mysqld"), mysql = find("mysql"), mysqladmin = find("mysqladmin");
  if (mysqld && mysql && mysqladmin) return { mysqld, mysql, mysqladmin };
}

const options = ["--no-defaults", "--skip-log-bin", "--mysqlx=OFF", "--innodb-buffer-pool-size=32M",
  "--innodb-redo-log-capacity=16M", "--innodb-flush-log-at-trx-commit=0", "--innodb-doublewrite=OFF",
  "--innodb-data-file-path=ibdata1:12M:autoextend", "--performance-schema=OFF", "--innodb-file-per-table=OFF"];
const session = `set session sql_mode='ANSI_QUOTES,PIPES_AS_CONCAT,NO_BACKSLASH_ESCAPES,STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION';
set names utf8mb4 collate utf8mb4_0900_bin;
set session time_zone='+00:00', cte_max_recursion_depth=100000, group_concat_max_len=67108864;
set session transaction isolation level read committed;
`;

export async function startMysql(tools: MysqlTools, logBin = false, settings: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "omem-mysql-"));
  const config = join(dir, "client.cnf");
  const client = ["--defaults-file=" + config];
  // 本人存过的登录路径会盖掉上面的配置，8.0 又没有 --no-login-paths：指到一个不存在的文件。
  const env = { ...process.env, MYSQL_TEST_LOGIN_FILE: join(dir, "no-login") };
  // 停库命令发出去就回来。进程还在收尾时删掉数据目录，它在 Linux 上会一直退不出来。
  let exited: Promise<unknown> | undefined;
  const removeDir: typeof rm = async (path, how) => { await exited; await rm(path, how); };
  const { children, stop } = ownServer(dir, { pid: "server.pid", starting: "starting.pid", exe: tools.mysqladmin, args: [...client, "shutdown"] }, env, removeDir);
  try {
    const windows = process.platform === "win32";
    const data = join(dir, "data");
    const initialize = (dest: string) => execFileSync(tools.mysqld, [...options, "--datadir=" + dest, "--initialize-insecure"],
      { stdio: "pipe", timeout: 60000, windowsHide: true });
    if (windows) copyTemplate(dir, "mysql", tools.mysqld, initialize);
    else initialize(data);

    const port = await freeLoopbackPort(), password = randomBytes(24).toString("hex");
    const init = join(dir, "init.sql"), log = join(dir, "server.log");
    writeFileSync(init, `alter user 'root'@'localhost' identified by '${password}';\ncreate database omem character set utf8mb4 collate utf8mb4_0900_bin;\n`, { mode: 0o600 });
    writeFileSync(config, `[client]\nprotocol=tcp\nhost=127.0.0.1\nport=${port}\nuser=root\npassword=${password}\n`, { mode: 0o600 });
    const server = spawn(tools.mysqld, [...options, ...settings, ...(logBin ? ["--log-bin"] : []), "--datadir=" + data, "--init-file=" + init, "--log-error=" + log,
      "--pid-file=" + join(dir, "server.pid"), "--bind-address=127.0.0.1", "--port=" + port, ...(windows ? ["--no-monitor"] : ["--socket=" + join(dir, "mysql.sock")])],
      { windowsHide: true, stdio: "ignore" });
    children.add(server);
    exited = once(server, "exit");
    writeFileSync(join(dir, "starting.pid"), String(server.pid));
    const deadline = Date.now() + 30000;
    while (true) {
      await setTimeout(100);
      if (server.exitCode !== null || Date.now() > deadline) throw new Error(readFileSync(log, "utf8"));
      if (spawnSync(tools.mysqladmin, [...client, "status"], { windowsHide: true, env }).status === 0) break;
    }
    children.delete(server);
    unlinkSync(join(dir, "starting.pid"));
    function mysql(sql: string, force = false, info = false) {
      const result = spawnSync(tools.mysql, [...client, "--batch", "--raw", "--skip-column-names", "--default-character-set=utf8mb4",
        ...(info ? ["-vv"] : []), ...(force ? ["--force"] : []), "omem"], { input: session + sql, encoding: "utf8", windowsHide: true, env, maxBuffer: 64 << 20 });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(result.stderr);
      return { stdout: result.stdout.replaceAll("\r\n", "\n"), stderr: result.stderr };
    }
    return { dir, pid: server.pid!, mysql, stop, connection: { host: "127.0.0.1", port, database: "omem", user: "root", password } };
  } catch (error) { await stop(); throw error; }
}

export async function withMysql<T>(tools: MysqlTools, callback: (db: Awaited<ReturnType<typeof startMysql>>) => Promise<T>, logBin = false) {
  const db = await startMysql(tools, logBin);
  try { return await callback(db); } finally { await db.stop(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const tools = findMysql();
  if (!tools) throw new Error("没找到 MySQL，请检查 PATH 或 OMEM_MYSQL_BIN");
  await withMysql(tools, async ({ mysql }) => {
    for (const file of ["compat", "baseline", "triggers"]) mysql(readFileSync(new URL(`../schema/mysql/${file}.sql`, import.meta.url), "utf8"));
    console.log(mysql("select version(), count(*) from information_schema.triggers where trigger_schema=database()").stdout);
  });
}
