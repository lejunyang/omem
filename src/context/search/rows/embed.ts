import type { App } from "../../../core/app.ts";
import { all, one, run, tx } from "../../../core/db.ts";
import { seqEach } from "../../../core/seq.ts";
import { contextActive } from "../../../kernel/modules/context-state.ts";
import { pack } from "../vectors/vector-codec.ts";
import { searchKinds, writtenKinds } from "./kinds.ts";
import { meaningOf } from "./store.ts";

/** 还没有向量、又该有的行。`name` 只按原名对，空行没有可算的。 */
const PENDING = "embedding is null and live = 1 and part <> 'name' and (title <> '' or text <> '')";
const inJson = "in (select value from json_each(?))";
/** 关着的种类不算，打开以后接着补。 */
const active = () => JSON.stringify(searchKinds().filter(k => contextActive(k.kind)).flatMap(writtenKinds).filter(contextActive));
const scope = (spaces?: readonly string[]) => (spaces ? ` and space_id ${inJson}` : "");
const scoped = (spaces?: readonly string[]) => (spaces ? [JSON.stringify(spaces)] : []);

export const pendingRows = async (app: App, spaces?: readonly string[]) =>
  (await one<{ n: number }>(app.db, `select count(*) n from search_rows where ${PENDING} and kind ${inJson}${scope(spaces)}`, active(), ...scoped(spaces)))!.n;
export const embeddedRows = async (app: App, spaces?: readonly string[]) =>
  (await one<{ n: number }>(app.db, `select count(*) n from search_rows where embedding is not null${scope(spaces)}`, ...scoped(spaces)))!.n;

type Waiting = { id: number; part: string; title: string; text: string };
/** 给最近写的 `limit` 行算向量（vectors/embeddings.ts 带着提供者和模型来调）。返回写回了几行。 */
export async function embedRows(app: App, spaces: readonly string[] | undefined, limit: number, encode: (texts: string[]) => Promise<Float32Array[] | null>): Promise<number> {
  const rows = await all<Waiting>(app.db, `select id,part,title,text from search_rows where ${PENDING} and kind ${inJson}${scope(spaces)} order by id desc limit ?`, active(), ...scoped(spaces), limit);
  if (!rows.length) return 0;
  const inputs = [...new Set(rows.map(meaningOf))], vectors = await encode(inputs);
  if (!vectors) return 0;
  const made = new Map(inputs.map((text, i) => [text, pack(vectors[i])]));
  // 行的文字不会改，只会删掉重写：编号还在，文字就还是刚才那一段。
  await tx(app.db, () => seqEach(rows, r => run(app.db, "update search_rows set embedding=? where id=?", made.get(meaningOf(r))!, r.id)));
  return rows.length;
}
