import type { Socket } from "node:net";
import type { Readable } from "node:stream";
import { safeInteger } from "./values.ts";
import { driverRequire } from "./dependencies.ts";
import type { MysqlOptions } from "./config.ts";
import type { Column, Result, QueryTransport, TxState, WireValue } from "./types.ts";

type Field = { name: string; columnType: number };
type Ok = { affectedRows: number; info: string; insertId: number | string; serverStatus: number };
type Callback = (error: Error | null, result: Ok | WireValue[][], fields: Field[]) => void;
type Client = {
  stream: Socket;
  on(event: "error", listener: (error: Error) => void): void;
  query(sql: string, callback: Callback): void;
  execute(sql: string, values: unknown[], callback?: Callback): { stream(): Readable };
  end(callback: (error?: Error) => void): void;
};
type Mysql = {
  createConnection(config: object): Client;
  TypedParameter: { BIGINT(value: number | bigint): unknown };
  Types: Record<number, string>;
};

const session = [
  "set names utf8mb4 collate utf8mb4_0900_bin",
  `set session sql_mode='ANSI_QUOTES,PIPES_AS_CONCAT,NO_BACKSLASH_ESCAPES,STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION',
    time_zone='+00:00', cte_max_recursion_depth=100000, group_concat_max_len=67108864, innodb_lock_wait_timeout=5`,
  "set session transaction isolation level read committed",
];

export async function openMysql(dir: string, options: MysqlOptions, signal?: AbortSignal, deadlineMillis = 30000): Promise<QueryTransport> {
  const mysql = driverRequire(dir)("mysql2") as Mysql;
  const { readOnly, readDeadline, ssl, ...address } = options;
  const client = mysql.createConnection({
    ...address, ssl: ssl && { ...(ssl === true ? {} : ssl), rejectUnauthorized: true, verifyIdentity: true },
    charset: "UTF8MB4_0900_BIN", flags: "-FOUND_ROWS", rowsAsArray: true,
    dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, decimalNumbers: true, jsonStrings: true,
    // mysql2 的缓存淘汰时调用 statement.close()，向服务器发 COM_STMT_CLOSE。服务器一共留 16,382 个，忙时有十几条连接。
    maxPreparedStatements: 256,
  });
  let transaction: TxState = "idle", disconnected: Error | undefined;
  const destroy = () => client.stream.destroy();
  client.on("error", error => { disconnected = error; destroy(); });
  const encode = (values: WireValue[]) => values.map(v => typeof v === "bigint" || typeof v === "number" && Number.isInteger(v)
    ? mysql.TypedParameter.BIGINT(safeInteger(v, "MySQL")) : v);
  const columns = (fields: Field[]): Column[] => fields.map(f => ({ name: f.name, type: mysql.Types[f.columnType], oid: f.columnType }));
  // BEGIN 和建函数等管理语句走 COM_QUERY，所有绑定值只走 COM_STMT_EXECUTE。
  const send = (sql: string, values?: WireValue[]) => new Promise<Result>((resolve, reject) => {
    if (disconnected) return reject(disconnected);
    const done: Callback = (error, data, fields) => {
      if (error) return reject(error);
      if (Array.isArray(data)) return resolve({ columns: columns(fields), rows: data, affected: 0, command: "SELECT", transaction });
      transaction = data.serverStatus & 1 ? "active" : "idle";
      resolve({ columns: [], rows: [], affected: data.affectedRows, info: data.info, insertId: data.insertId, command: sql, transaction });
    };
    if (values) client.execute(sql, encode(values), done);
    else client.query(sql, done);
  });
  signal?.addEventListener("abort", destroy);
  try {
    for (const sql of session) await send(sql);
    // 断开连接不会停掉服务器上的查询。比这边的期限晚一秒，到时它自己停。
    await send(`set session max_execution_time=${deadlineMillis + 1000}`);
    if (readOnly) await send("set session transaction read only");
    client.stream.unref();
  } catch (error) { destroy(); throw error; }
  finally { signal?.removeEventListener("abort", destroy); }
  // 读进程逐个处理任务。普通查询和流式读取都在实际执行的那条会话上设剩余时间。
  const bound = async () => {
    const until = readDeadline!();
    await send(`set session max_execution_time=${until ? Math.max(1, until - Date.now()) : deadlineMillis + 1000}`);
  };
  return {
    get transaction() { return transaction; },
    get lost() { return !!disconnected || client.stream.destroyed; },
    destroy,
    execute(sql, values) {
      const args = sql === "BEGIN" ? undefined : values;
      return readDeadline ? bound().then(() => send(sql, args)) : send(sql, args);
    },
    async script(sql) { await send(sql); return []; },
    async cursor(sql, values) {
      if (disconnected) throw disconnected;
      if (readDeadline) await bound();
      const stream = client.execute(sql, encode(values)).stream();
      const fields: Column[] = [];
      stream.once("fields", (f: Field[]) => fields.push(...columns(f)));
      const iterator = stream[Symbol.asyncIterator]();
      return {
        columns: fields,
        async read(count) {
          const rows: WireValue[][] = [];
          while (rows.length < count) {
            const next = await iterator.next();
            if (next.done) break;
            rows.push(next.value);
          }
          return rows;
        },
        async close() {
          // stream.destroy() 单独调用会继续排空结果。中途停止时直接断开这条扫描专用连接。
          if (!stream.readableEnded) destroy();
          stream.destroy();
        },
      };
    },
    async close() {
      if (client.stream.destroyed) return;
      client.stream.ref();
      await new Promise<void>((resolve, reject) => client.end(error => error ? reject(error) : resolve()));
    },
  };
}
