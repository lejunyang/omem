import { one, run } from "../../../core/db.ts";
import { now } from "../../../core/util.ts";
import { extend } from "../../../kernel/modules/extension-points.ts";
import { objectId, objectRow } from "../plugins/object-read.ts";

// 订阅带来的事项（context/items/providers.ts）直接挂上它的对象，和导入在同一个事务里，所以要同步登记。
// 先占一行，状态由下一轮 object-poll 去读；读到之前显示“还没读到”。
extend("flows", "importedObject", (app, { itemId, kind, key, title, link }) => {
  const id = objectId(kind, key), at = now();
  if (!objectRow(app, id)) run(app.db, "insert into flow_objects(id,kind,key,title,status,link,changed_at,updated_at) values(?,?,?,?,'',?,?,?)", id, kind, key, title, link, at, at);
  if (!one(app.db, "select 1 from item_materials where item_id=? and kind='object' and ref=?", itemId, id))
    run(app.db, "insert into item_materials(item_id,kind,ref,label,meta,added_by,created_at) values(?,'object',?,?,'{}','agent',?)", itemId, id, title, at);
});
