import type { App } from "../../../core/app.ts";
import { all, one, run } from "../../../core/db.ts";
import { type Encode, type Refused, storeBatch } from "../vectors/encode-refused.ts";
import { pack } from "../vectors/vector-codec.ts";
import { openKinds } from "./kinds.ts";
import { meaningOf } from "./store.ts";

/** 还没有向量、又该有的行。`name` 只按原名对，空行没有可算的。 */
const PENDING = "embedding is null and live = 1 and part <> 'name' and (title <> '' or text <> '')";
const inJson = "in (select value from json_each(?))";
const scope = (spaces?: readonly string[]) => (spaces ? ` and space_id ${inJson}` : "");
const scoped = (spaces?: readonly string[]) => (spaces ? [JSON.stringify(spaces)] : []);
/** 关着的子类不算，打开以后接着补。 */
const open = (kind: string) => JSON.stringify(openKinds(kind));

export const pendingRows = async (app: App, kind: string, spaces?: readonly string[]) =>
  (await one<{ n: number }>(app.db, `select count(*) n from search_rows where ${PENDING} and kind ${inJson}${scope(spaces)}`, open(kind), ...scoped(spaces)))!.n;
export const embeddedRows = async (app: App, spaces?: readonly string[]) =>
  (await one<{ n: number }>(app.db, `select count(*) n from search_rows indexed by search_rows_embedded where embedding is not null${scope(spaces)}`, ...scoped(spaces)))!.n;

type Waiting = { id: number; part: string; title: string; text: string };
/** 给一个种类里最近写的 `limit` 行算向量（vectors/embeddings.ts 带着提供者和模型来调）。返回处理了几行。 */
export async function embedRows(kind: string, app: App, spaces: readonly string[] | undefined, limit: number, refused: Refused, encode: Encode): Promise<number> {
  const rows = refused.pick(await all<Waiting>(app.db, `select id,part,title,text from search_rows where ${PENDING} and kind ${inJson}${scope(spaces)} order by id desc limit ?`,
    open(kind), ...scoped(spaces), limit + refused.size), meaningOf, limit);
  if (!rows.length) return 0;
  const inputs = [...new Set(rows.map(meaningOf))], vectors = await encode(inputs);
  if (!vectors) return 0;
  const made = new Map(inputs.map((text, i) => [text, vectors[i]]));
  // 行的文字不会改，只会删掉重写。但 SQLite 会把删掉的最大编号再发一次，所以写回时要核对。
  return storeBatch(app, refused, rows, meaningOf, rows.map(r => made.get(meaningOf(r))!), (r, vector) =>
    run(app.db, "update search_rows set embedding=? where id=? and title=? and text=?", pack(vector), r.id, r.title, r.text));
}
