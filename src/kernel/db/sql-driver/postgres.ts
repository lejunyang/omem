import { driverRequire } from "./dependencies.ts";
import { driverError, SqlDriverError } from "./errors.ts";
import type { PostgresOptions } from "./config.ts";
import { HISTORY_COLUMNS, type Column, type Result, type Transport, type TxState, type WireValue } from "./types.ts";

type Field = { name: string; dataTypeID: number; tableID: number; columnID: number };
type PgResult = { fields: Field[]; rows: WireValue[][]; rowCount: number | null; command: string };
type Protocol = { on(event: string, listener: (message: { status: string }) => void): void; once(event: string, listener: () => void): void; removeListener(event: string, listener: () => void): void; parse(config: { text: string }): void; describe(config: { type: string; name: string }): void; sync(): void; stream: { destroy(): void; destroyed: boolean } };
type PgQuery = { submit(connection: Protocol): void };
type PgClient = {
  ref(): void; unref(): void;
  connect(): Promise<void>; end(): Promise<void>;
  query(config: { text: string; values?: unknown[]; rowMode: "array" } | PgQuery, callback?: (error: unknown, result: PgResult) => void): Promise<PgResult | PgResult[]>;
  connection: Protocol; readyForQuery: boolean; processID: number;
  on(event: string, listener: (error: unknown) => void): void;
  once(event: string, listener: (error: unknown) => void): void;
  removeListener(event: string, listener: (error: unknown) => void): void;
};
type PgCursor = { read(count: number): Promise<WireValue[][]>; close(): Promise<void>; handleRowDescription(message: { fields: Field[] }): void; on(event: string, listener: (error: unknown) => void): void };
const columns = (fields: Field[]): Column[] => fields.map(f => ({ name: f.name, type: String(f.dataTypeID), oid: f.dataTypeID, ...(f.tableID ? { table: String(f.tableID) } : {}), ...(f.columnID ? { column: String(f.columnID) } : {}) }));

/** One asynchronous client per transport. Dynamic loading is confined to this boundary. */
export async function openPostgres(dir: string, options: PostgresOptions, signal?: AbortSignal): Promise<Transport> {
  options = { ...options, connectionTimeoutMillis: options.connectionTimeoutMillis ?? 5000 };
  const loadDriverPackage = driverRequire(dir);
  const pg = loadDriverPackage("pg") as { Client: new (config: unknown) => PgClient; Query: new (config: unknown) => PgQuery; types: { getTypeParser(oid: number, format?: string): (value: string) => unknown } };
  const CursorClass = loadDriverPackage("pg-cursor") as new (sql: string, values: unknown[], config: unknown) => PgCursor;
  // Keep JSON/date/time lossless text. bytea retains pg's byte parser. No global pg parser mutation.
  const textOids = new Set([20, 114, 3802, 1082, 1083, 1114, 1184, 1186, 1266, 1700]);
  const types = { getTypeParser: (oid: number, format?: string) => textOids.has(oid) ? (value: string) => value : pg.types.getTypeParser(oid, format) };
  const client = new pg.Client({ ...options, types });
  let transaction: TxState = "idle", disconnected: unknown;
  const liveCursors = new Set<PgCursor>();
  client.on("error", error => { disconnected = driverError(error); client.connection.stream.destroy(); });
  client.connection.on("readyForQuery", message => { transaction = message.status === "T" ? "active" : message.status === "E" ? "failed" : "idle"; });
  const destroy = () => client.connection.stream.destroy();
  signal?.addEventListener("abort", destroy);
  // The request timer keeps an active query alive. An idle client must let a command exit.
  try { await client.connect(); client.unref(); }
  catch (error) { destroy(); throw driverError(error); }
  finally { signal?.removeEventListener("abort", destroy); }
  const check = () => { if (disconnected) throw disconnected; };
  const ready = () => client.readyForQuery || disconnected ? Promise.resolve() : new Promise<void>((resolve, reject) => {
    const done = () => { client.removeListener("error", fail); resolve(); };
    const fail = (error: unknown) => { client.connection.removeListener("readyForQuery", done); reject(driverError(error)); };
    client.connection.once("readyForQuery", done); client.once("error", fail);
  });
  const failed = async (error: unknown, committing = false): Promise<never> => {
    try { await ready(); }
    finally { throw driverError(error, committing); }
  };
  const encode = (values: WireValue[]) => values.map(v => v instanceof Uint8Array ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v);
  const execute = async (sql: string, values: WireValue[]): Promise<Result> => {
    check();
    try {
      const result = await client.query({ text: sql, values: encode(values), rowMode: "array" });
      if (Array.isArray(result)) throw new SqlDriverError("sql");
      return { columns: columns(result.fields), rows: result.rows, affected: result.rowCount ?? 0, command: result.command, transaction };
    } catch (error) { return failed(error, /^\s*commit\b/i.test(sql)); }
  };
  return {
    get transaction() { return transaction; }, get lost() { return !!disconnected || client.connection.stream.destroyed; }, execute, destroy,
    async describe(sql) {
      check();
      const query = new pg.Query({ text: sql, rowMode: "array", types });
      // Parse + Describe + Sync only: never execute, including INSERT ... RETURNING.
      query.submit = connection => { connection.parse({ text: sql }); connection.describe({ type: "S", name: "" }); connection.sync(); };
      try { return await new Promise<Column[]>((resolve, reject) => { client.query(query, (error, result) => error ? reject(driverError(error)) : resolve(columns(result.fields))); }); }
      catch (error) { return failed(error); }
    },
    async script(sql) {
      check();
      try {
        const output = await client.query({ text: sql, rowMode: "array" });
        // Only the insert-history rows travel back; other script results are discarded as before.
        return (Array.isArray(output) ? output : [output]).filter(r => r.fields?.length >= 2 && r.fields.at(-2)!.name === HISTORY_COLUMNS[0] && r.fields.at(-1)!.name === HISTORY_COLUMNS[1]).flatMap(r => r.rows);
      }
      catch (error) { return failed(error); }
    },
    async cursor(sql, values) {
      check();
      const cursor = new CursorClass(sql, encode(values), { rowMode: "array", types });
      let settled = false;
      const described = new Promise<Column[]>((resolve, reject) => {
        const noData = () => { settled = true; resolve([]); };
        client.connection.once("noData", noData);
        const original = cursor.handleRowDescription.bind(cursor);
        cursor.handleRowDescription = message => { client.connection.removeListener("noData", noData); original(message); settled = true; resolve(columns(message.fields)); };
        cursor.on("error", error => { client.connection.removeListener("noData", noData); if (!settled) reject(driverError(error)); });
      });
      // pg-cursor holds its portal until close/EOF; the scan owns this connection.
      client.query(cursor as unknown as PgQuery);
      liveCursors.add(cursor);
      try {
        const metadata = await described;
        return { columns: metadata,
          async read(count) { check(); try { return await cursor.read(count); } catch (error) { return failed(error); } },
          async close() { if (!liveCursors.delete(cursor)) return; check(); try { await cursor.close(); } catch (error) { throw driverError(error); } },
        };
      } catch (error) { liveCursors.delete(cursor); return failed(error); }
    },
    async cancel() {
      check();
      const cancelClient = new pg.Client({ ...options, types });
      cancelClient.on("error", () => {});
      try { await cancelClient.connect(); await cancelClient.query({ text: "select pg_cancel_backend($1)", values: [client.processID], rowMode: "array" }); }
      catch (error) { throw driverError(error); }
      finally { cancelClient.connection.stream.destroy(); }
    },
    async close() {
      if (disconnected) { client.connection.stream.destroy(); return; }
      client.ref();
      try { for (const cursor of liveCursors) await cursor.close(); liveCursors.clear(); await client.end(); }
      catch (error) { client.connection.stream.destroy(); throw driverError(error); }
    },
  };
}
