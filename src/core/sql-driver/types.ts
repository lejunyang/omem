/** Transport modules live in the data driver directory or a trusted plugin; never in SQL callers. */
export type WireValue = null | string | number | bigint | boolean | Uint8Array;
export type TxState = "idle" | "active" | "failed";
/** Hidden trailing columns of a write: the row's rowid and whether this statement inserted it. */
export const HISTORY_COLUMNS = ["__omem_rowid", "__omem_inserted"] as const;
export type Column = { name: string; type: string; oid: number; table?: string; column?: string };
export type Result = { columns: Column[]; rows: WireValue[][]; affected: number | bigint; command: string; transaction: TxState };
export interface Cursor { columns: Column[]; read(count: number): Promise<WireValue[][]>; close(): Promise<void> }
export interface Transport {
  execute(sql: string, values: WireValue[]): Promise<Result>;
  describe(sql: string): Promise<Column[]>;
  /** Runs a multi-statement script; returns the rows of its results whose last two columns are the insert-history pair. */
  script(sql: string): Promise<WireValue[][]>;
  cursor(sql: string, values: WireValue[]): Promise<Cursor>;
  cancel(): Promise<void>;
  close(): Promise<void>;
  readonly transaction: TxState;
}
/** Future plugin module contract only; registration/trust/loading are not implemented. */
export type TransportModule = { module: string; dialect: "postgres" | "mysql" };
export type TransportProvider = { open(config: Record<string, unknown>): Promise<Transport> };
export type Request = { method: "execute"; sql: string; values: WireValue[] }
  | { method: "describe" | "script"; sql: string }
  | { method: "cursor-open"; sql: string; values: WireValue[] }
  | { method: "cursor-read"; id: number; count: number }
  | { method: "cursor-close"; id: number }
  | { method: "cancel" | "close" };
export type Response = { result?: Result; columns?: Column[]; rows?: WireValue[][]; cursor?: number; transaction: TxState };
