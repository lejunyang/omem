import { compareRows, decodeValue, type ValueRow } from '../src/kernel/db/sql-values.ts';

export const TRIGGER_VALUE_RULES = [
  { column: 'sync_key', rule: '空键补 32 位小写十六进制；同表唯一；已存键不变，显式键逐字比较' },
  { column: 'sync_updated_at', rule: 'UTC 毫秒格式；生成值在该次双库回放时窗内；显式或未维护值逐字比较；允许同毫秒不递增' },
  { column: 'attention_at', rule: 'UTC 毫秒；维护值至少旧值加 1 ms；未来旧值按精确 +1 ms；显式值逐字比较' },
  { column: 'change_log.at', rule: 'UTC 毫秒格式且在回放时窗内；实体、空间、操作及事件次序严格比较' },
  { column: '派生表 id/seq/rowid', rule: '按自然键或事件次序对应；生成值唯一且为正整数，分配序列下界与单调性另测；其他列严格比较' },
] as const;
const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
export interface TriggerValueWindow { start: number; end: number }
/** Canonicalize only verified nondeterminism; never omit columns. Raw reports retain values. */
export function triggerValueComparison(expected: ValueRow[], actual: ValueRow[], columns: Set<string>, window: TriggerValueWindow, ordered: boolean, keys = new Map<string, string>(), primaryKey: string[] = []) {
  const errors: string[] = [];
  if (columns.has('sync_key') && expected.length === actual.length) {
    for (const row of expected) {
      const identity = primaryKey.length && primaryKey.every(k => Object.hasOwn(row, k)) ? primaryKey
        : Object.keys(row).filter(k => !columns.has(k));
      const sameRecord = (r: ValueRow) => identity.every(k => compareRows([{v:row[k]}],[{v:r[k]}],true)!=='different');
      const peer = actual.find(r => sameRecord(r) && typeof row.sync_key === 'string' && keys.get(row.sync_key) === r.sync_key)
        ?? actual.find(sameRecord);
      if (!peer) continue;
      const left = row.sync_key, right = peer.sync_key;
      if (typeof left === 'string' && typeof right === 'string' && /^[0-9a-f]{32}$/.test(left) && /^[0-9a-f]{32}$/.test(right)) {
        if (keys.has(left) && keys.get(left) !== right || [...keys].some(([k, v]) => k !== left && v === right)) errors.push('sync_key 对应关系变化或重复');
        else keys.set(left, right);
      }
    }
  }
  const normalize = (rows: ValueRow[], other: ValueRow[]) => rows.map((row, n) => Object.fromEntries(Object.entries(row).map(([column, value]) => {
    if (!columns.has(column)) return [column, value];
    // Identical imported or explicitly supplied values keep their literal comparison.
    if (other.some(r => r[column] === value)) return [column, value];
    const text = String(decodeValue(value));
    if (column === 'sync_key') {
      if (!/^[0-9a-f]{32}$/.test(text)) errors.push(`${column} 格式错误`);
      if (rows.some((r, i) => i !== n && r[column] === value)) errors.push(`${column} 重复`);
      return [column, '<generated-sync-key>'];
    }
    if (['sync_updated_at', 'attention_at', 'at'].includes(column)) {
      const time = Date.parse(text);
      if (!iso.test(text) || !Number.isFinite(time) || time < window.start || time > window.end) errors.push(`${column} 格式或回放时间窗错误`);
      return [column, '<generated-time>'];
    }
    return [column, value];
  })) as ValueRow);
  const left = normalize(expected, actual), right = normalize(actual, expected);
  return { category: errors.length ? 'different' as const : compareRows(left, right, ordered), errors };
}

/** Identity correspondence is explicit and confined to trigger-produced tables. */
export function derivedIdentityRows(rows: ValueRow[], identity: string, orderKeys: string[]): { rows: ValueRow[]; valid: boolean } {
  const ids = rows.map(row => BigInt(String(decodeValue(row[identity]))));
  const valid = ids.every(id => id > 0n) && new Set(ids.map(String)).size === ids.length;
  const sorted = [...rows].sort((a, b) => {
    if (!orderKeys.length) return BigInt(String(decodeValue(a[identity]))) < BigInt(String(decodeValue(b[identity]))) ? -1 : 1;
    return JSON.stringify(orderKeys.map(k => a[k])).localeCompare(JSON.stringify(orderKeys.map(k => b[k])));
  });
  return { valid, rows: sorted.map((row, n) => ({ ...row, [identity]: n + 1 })) };
}
