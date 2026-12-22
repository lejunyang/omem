import type { App } from "../../../core/app.ts";
import { one, setKv } from "../../../core/db.ts";
import { nameForOthers } from "../../../core/users.ts";
import { truncate } from "../../../core/util.ts";
import { notify } from "../../../kernel/asks/notify.ts";
import { decisionMakers } from "../../../kernel/identity/decisions.ts";
import { can } from "../../../kernel/identity/permissions.ts";
import { linePeople, mayFollow, setLineOwner } from "./people.ts";
import { openSharedLines } from "./shared-lines.ts";

/**
 * 主人停用或离开线所在的空间时（docs/v2/loops/team-tracking.md 4.4）：有代理负责人就由他接手成为主人，没有就请空间
 * 管理者指定一位，指定后下一次巡检接手。空间管理者每位主人只收到一次通知。
 */
export function handOverLines(app: App) {
  for (const line of openSharedLines(app, Number.MAX_SAFE_INTEGER)) {
    if (can(app, line.userId, "space.read", line.spaceId)) continue;
    const gone = nameForOthers(app, line.userId), title = truncate(line.title, 30);
    const steward = linePeople(app, line.id).find(p => p.steward && mayFollow(app, p.userId, line));
    const key = `line_owner_gone:${line.id}`;
    if (steward) setLineOwner(app, line.id, steward.userId, `${gone}已停用或离开这个空间，由代理负责人${steward.name}接手，现在是这条线的主人`);
    else if (one<{ value: string }>(app.db, "select value from kv where key = ?", key)?.value === line.userId) continue;
    else setKv(app.db, key, line.userId);
    const told = new Set([...decisionMakers(app, { action: "space.manage", spaceId: line.spaceId }), ...(steward ? [steward.userId] : [])]);
    for (const userId of told) notify(app, {
      userId, entity: "item", plain: true, link: `#/work/${line.id}`,
      title: steward ? `「${title}」的主人换成了${steward.name}` : `「${title}」没有主人了`,
      body: steward ? `${gone}已停用或离开这个空间，由代理负责人${steward.name}接手。`
        : `${gone}已停用或离开这个空间，这条线也没有代理负责人，现在没人每天看，也没人能定它的事。在线页“人和群 → 跟进的人”里指定一位代理负责人，他会自动接手。`,
    });
  }
}
