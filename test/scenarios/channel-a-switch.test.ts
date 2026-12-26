// The enabled projection changes at module sync; historical identity remains available even in a cold, offline reader.
import { expect, it } from "vitest";
import { syncModules } from "../../src/kernel/modules/host.ts";
import { storedChannelSemantics } from "../../src/kernel/channels/stored-semantics.ts";
import { mentionChannel, mentionChannels } from "../../src/loops/mentions/channel.ts";
import "../../src/adapters/channels/lark/messages/lark-mentions.ts";
import "../../src/adapters/channels/lark/hooks/stored-semantics.ts";
import { testApp, testLarkConfig } from "../helpers.ts";

it("飞书开→关→重开没有残留或重复登记；历史身份不随活动渠道消失", async () => {
  const app = await testApp();
  testLarkConfig(app).ownerOpenId = "ou_z1_owner";
  try {
    for (const off of [false, true, false]) {
      syncModules({ modules: { disabled: off ? ["lark"] : [] } });
      expect(mentionChannels().filter(c => c.id === "lark")).toHaveLength(off ? 0 : 1);
      // A handling's own channel is still found while it is off: the channel then refuses to reply itself.
      expect(mentionChannel(undefined)).toBe(mentionChannel("lark"));
      const stored = storedChannelSemantics("lark");
      expect(stored?.ownerIds(app, "owner")).toEqual({ primary: "ou_z1_owner", extra: [] });
      expect(stored?.ownerIds(app, "unrelated-member")).toEqual({ primary: null, extra: [] });
    }
  } finally { syncModules({ modules: { disabled: [] } }); app.db.close(); }
});
