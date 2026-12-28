import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/**
 * 外来的内容都要先过检查点（docs/v2/context/capture-privacy.md 5.2）：一份材料走 `bringIn` / `bringLine`
 * （src/context/sources/filter/intake.ts），飞书的消息在分成三份之前过 `hear`（personal/screen.ts）。
 * 直接写库的地方都列在这里，写明为什么不用过。新加的写入两样都没有，就在这里失败。
 */
const DIRECT: Record<string, [number, string]> = {
  "src/context/sources/filter/intake.ts": [7, "检查点自己：看过以后从这里写"],
  "src/context/sources/filter/share.ts": [2, "团队空间里处理过的副本：看过以后写"],
  "src/context/sources/filter/redo.ts": [1, "重新处理：看过以后写"],
  "src/context/sources/store.ts": [2, "写库函数自己（续写也从它走）"],
  "src/context/sources/import.ts": [3, "目录导入的进程里，仓库自己的文件；omem 自己写的文字"],
  "src/context/sources/activity.ts": [1, "omem 自己记的代码活动"],
  "src/context/sources/work.ts": [1, "工作文件"],
  "src/context/sources/code/code-baseline.ts": [1, "代码索引"],
  "src/loops/coding/branch/worktree-index.ts": [1, "代码索引"],
  "src/loops/improve/worlds/intake.ts": [2, "评测回放：只往临时重建的冻结库里放，那些材料收进来时已经处理过"],
  "src/loops/mocks/assist.ts": [1, "Mock 助手这次用的页面采样"],
  "src/context/erasure/chats.ts": [2, "删除：把几行换成“已删除”，和放回去"],
  "src/context/erasure/traces.ts": [1, "删除：清掉和助手的对话里带出来的几段"],
  "src/context/items/members/assigned-sweep.ts": [1, "指派清点自己写的依据"],
  "src/context/items/tracking/groups/join.ts": [1, "建一份空的群聊，等消息进来"],
  "src/kernel/agent/session/threads.ts": [1, "和助手的对话"],
  "src/kernel/peers/federation.ts": [1, "别的服务的镜像空间，那边已经处理过"],
  "src/kernel/peers/pull.ts": [1, "自己另一台设备的数据，整行照搬"],
  "src/app/hooks.ts": [2, "本机编码 Agent 的会话记录"],
  "src/adapters/channels/lark/messages/lark-messages.ts": [1, "飞书消息：调用它的几处都先过 hear"],
  "src/adapters/channels/lark/messages/recall-material.ts": [1, "撤回：把一行换成“已撤回”"],
  "src/adapters/channels/lark/messages/lark-chat-roll.ts": [1, "换月时插一份空的"],
  "src/adapters/channels/lark/messages/lark-chat-rebuild.ts": [1, "正文被盖掉的，按已经收下的消息重新拼：处理过的几行照处理过的写"],
  "src/adapters/channels/lark/docs/import.ts": [1, "给已经收下的文档补上互相的链接"],
  "src/adapters/channels/lark/docs/lark-resource-parse.ts": [1, "在已经收下的那一行后面加附件的编号"],
};
const WRITES = /(?<!\w|(?<!\.\.)\.)(?:upsertSource|appendToSource|importText)\(|insert into sources\s*\(/g;
/** 声明和注释里的不算。 */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "").replace(/export (?:(?:async )?function (?:upsertSource|appendToSource)\(|const importText = (?:async )?\()/g, "");

const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "src"], { encoding: "utf8", maxBuffer: 1 << 26 }).split("\0").filter((f) => f.endsWith(".ts") && !f.startsWith("src/kernel/db/"));
const found = Object.fromEntries(files.flatMap((f) => { const n = code(readFileSync(f, "utf8")).match(WRITES)?.length ?? 0; return n ? [[f, n]] : []; }));

it("直接写材料的地方都在名单里", () => {
  expect(found).toEqual(Object.fromEntries(Object.entries(DIRECT).map(([f, [n]]) => [f, n])));
});

it("飞书消息的每条入库路径都先过 hear", () => {
  const callers = files.filter((f) => !f.endsWith("/lark-messages.ts") && /(?<!typeof )persistChatMessages\(/.test(code(readFileSync(f, "utf8"))));
  expect(callers.sort()).toEqual([
    "src/adapters/channels/lark/bot/lark-bot-history.ts", "src/adapters/channels/lark/bot/lark-bot.ts", "src/adapters/channels/lark/bot/resources.ts", "src/adapters/channels/lark/hooks/materials.ts",
    "src/adapters/channels/lark/lark-member-capture.ts", "src/adapters/channels/lark/lark-personal.ts", "src/adapters/channels/lark/messages/lark-history.ts",
    "src/adapters/channels/lark/tools/member-capture.ts",
  ]);
  for (const f of callers) expect(readFileSync(f, "utf8"), f).toMatch(/await hear\(|heardIn\(|kept\(m\)/);
});
