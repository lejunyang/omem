/** Transport modules live in the data driver directory or a trusted plugin; never in SQL callers. */
export type WireValue = null | string | number | bigint | boolean | Uint8Array;
export type TxState = "idle" | "active" | "failed";
/** Hidden trailing columns of a write: the row's rowid and whether this statement inserted it. */
export const HISTORY_COLUMNS = ["__omem_rowid", "__omem_inserted"] as const;
export type Column = { name: string; type: string; oid: number; table?: string; column?: string };
export type Result = { columns: Column[]; rows: WireValue[][]; affected: number | bigint; info?: string; insertId?: number | string; command: string; transaction: TxState };
export interface Cursor { columns: Column[]; read(count: number): Promise<WireValue[][]>; close(): Promise<void> }
export interface QueryTransport {
  execute(sql: string, values: WireValue[]): Promise<Result>;
  /** Runs a multi-statement script; returns the rows of its results whose last two columns are the insert-history pair. */
  script(sql: string): Promise<WireValue[][]>;
  cursor(sql: string, values: WireValue[]): Promise<Cursor>;
  destroy(): void;
  close(): Promise<void>;
  /** The connection is gone: the server closed it, or it was destroyed. */
  readonly lost: boolean;
  readonly transaction: TxState;
}
export interface Transport extends QueryTransport {
  describe(sql: string): Promise<Column[]>;
  cancel(): Promise<void>;
}
/** Future plugin module contract only; registration/trust/loading are not implemented. */
export type TransportModule = { module: string; dialect: "postgres" | "mysql" };
export type TransportProvider = { open(config: Record<string, unknown>): Promise<Transport> };
