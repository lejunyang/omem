import { expect, it } from "vitest";
import { allowOf, allowText, blankRow, guestFrom, queryOptions, rowsOf, type GuestAllow } from "../../web/src/modules/agent/lib/guest-mode.ts";

const allow: GuestAllow[] = [
  { command: "acct", subcommands: ["user get", "log"], except: ["log tail"], readOnly: true, lead: ["--site=", "--json"] },
  { command: "other-cli" },
];

it("访客命令在表单和档案之间来回不丢字段，空行不保存，新加的默认只能查询", () => {
  expect(allowOf(rowsOf(allow))).toEqual(allow);
  expect(guestFrom({ allow })?.allow).toEqual(allow);
  expect(allowOf([blankRow()])).toEqual([]);
  expect(allowOf([{ ...blankRow(), command: " acct ", lead: " --site=  --json " }])).toEqual([{ command: "acct", readOnly: true, lead: ["--site=", "--json"] }]);
});

it("只读展示和查询清单写成人能看懂的一行", () => {
  expect(allow.map(allowText)).toEqual(["acct：user get、log（不含 log tail），只能查询", "other-cli：全部子命令"]);
  const list = [{ subcommand: "log", label: "查日志", count: 12 }, { subcommand: "team" }];
  expect(queryOptions(list, ["team"])).toEqual([{ value: "log", label: "log", hint: "查日志 · 12 条查询" }]);
});
