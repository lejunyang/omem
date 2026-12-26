// The Feishu reading of stored history (kernel/channels/stored-semantics.ts, L1b-3), against the expressions the
// readers had before (`app.config.lark.ownerOpenId`, `bots[].ownerOpenId/userId`, `commands.signature.trim()`):
// with the module on the answers are the same for every shape the settings schema gives, with it off too, and a
// section the schema would not give (missing, malformed) reads as not set or as the default signature, never wider.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../../../../../src/core/app.ts";
import { DEFAULT_SIGNATURE } from "../../../../../src/adapters/channels/lark/module/config.ts";
import { extensions, registeredExtensions } from "../../../../../src/kernel/modules/extension-points.ts";
import { setDisabledModules } from "../../../../../src/kernel/modules/switch.ts";
import { storedChannelSemantics } from "../../../../../src/kernel/channels/stored-semantics.ts";
import "../../../../../src/adapters/channels/lark/hooks/stored-semantics.ts";
import { testApp, testLarkConfig, type TestLarkConfig } from "../../../../helpers.ts";

type Bot = TestLarkConfig["bots"][number];
const bot = (id: string, extra: Partial<Bot>): Bot => ({ id, appId: `cli_${id.replace(/-/g, "")}`, agent: "assistant", enabled: true, ...extra });

// What chatFacts (blocker-facts.ts) did before: the main bot's owner for the owner's items, each extra bot's for its user.
const beforeIds = (app: App, userId: string) => ({
  primary: userId === "owner" && testLarkConfig(app).ownerOpenId ? testLarkConfig(app).ownerOpenId : null,
  extra: testLarkConfig(app).bots.filter((b) => (b.userId ?? "owner") === userId && b.ownerOpenId).map((b) => b.ownerOpenId!),
});
// What the signature readers did before: decision-log / notify-outcome in SQL (`? = '' or instr(content, ?) = 0`),
// owner-notification-knowledge in JS (`!signature || !text.trimEnd().endsWith(signature)`); true = left out as not the owner's.
const beforeSigned = (app: App, text: string, markAt: "anywhere" | "end") => {
  const signature = testLarkConfig(app).commands.signature.trim();
  return markAt === "end" ? !!signature && text.trimEnd().endsWith(signature) : signature !== "" && text.includes(signature);
};

let app: App;
beforeEach(async () => { app = await testApp(); });
afterEach(() => {
  setDisabledModules([]);
  app.db.close();
});
const section = () => app.config as unknown as Record<string, unknown>;
const handler = () => storedChannelSemantics("lark")!;

it("飞书登记了历史语义处理者；模块关着时启用模块的扩展里没有它，按渠道仍经 registeredExtensions 找到", () => {
  const entry = registeredExtensions("storedChannelSemantics").filter((r) => r.module === "lark");
  expect(entry).toHaveLength(1);
  expect(entry[0].handler.channel).toBe("lark");
  expect(storedChannelSemantics("lark")).toBe(entry[0].handler);
  expect(extensions("storedChannelSemantics")).toContain(entry[0].handler);
  setDisabledModules(["lark"]);
  expect(extensions("storedChannelSemantics")).not.toContain(entry[0].handler);
  expect(storedChannelSemantics("lark")).toBe(entry[0].handler);
  expect(storedChannelSemantics("telegram")).toBeNull();
});

describe("ownerIds：主应用主体和额外机器人主体", () => {
  const mains = [undefined, "", " ", "ou_boss"];
  const botSets: Bot[][] = [
    [],
    [bot("helper", { ownerOpenId: "ou_boss_helper" })],
    [bot("helper", { ownerOpenId: "ou_boss_helper", userId: "owner" }), bot("wang-bot", { ownerOpenId: "ou_wang_bot", userId: "wang" })],
    [bot("lin-bot", { ownerOpenId: "ou_lin_bot", userId: "lin" }), bot("empty-user", { ownerOpenId: "ou_empty_user", userId: "" }), bot("no-owner", {}), bot("blank", { ownerOpenId: "" })],
  ];
  const users = ["owner", "wang", "lin", "zhou", ""];

  it("飞书开着和关着，每种配置、每个用户都和改前的读法相同", () => {
    for (const off of [false, true]) {
      setDisabledModules(off ? ["lark"] : []);
      for (const main of mains) for (const bots of botSets) {
        testLarkConfig(app).ownerOpenId = main;
        testLarkConfig(app).bots = bots;
        for (const user of users) expect(handler().ownerIds(app, user), `${off ? "关" : "开"} ${main} ${bots.map((b) => b.id)} ${user}`).toEqual(beforeIds(app, user));
      }
    }
  });

  it("额外机器人主体归它配置的用户，缺省是本人；缺主应用主体时 primary 为空，不拿额外机器人主体顶替", () => {
    testLarkConfig(app).ownerOpenId = undefined;
    testLarkConfig(app).bots = [bot("helper", { ownerOpenId: "ou_boss_helper" }), bot("wang-bot", { ownerOpenId: "ou_wang_bot", userId: "wang" })];
    expect(handler().ownerIds(app, "owner")).toEqual({ primary: null, extra: ["ou_boss_helper"] });
    expect(handler().ownerIds(app, "wang")).toEqual({ primary: null, extra: ["ou_wang_bot"] });
    testLarkConfig(app).ownerOpenId = "ou_boss";
    expect(handler().ownerIds(app, "owner")).toEqual({ primary: "ou_boss", extra: ["ou_boss_helper"] });
    expect(handler().ownerIds(app, "wang")).toEqual({ primary: null, extra: ["ou_wang_bot"] });
  });

  it("原始段缺失或写错：当没配，不抛错，不多认人", () => {
    const empty = { primary: null, extra: [] };
    for (const value of [undefined, null, "ou_boss", 42, ["ou_boss"]]) {
      if (value === undefined) delete section().lark;
      else section().lark = value;
      for (const user of users) expect(handler().ownerIds(app, user)).toEqual(empty);
    }
    section().lark = { ownerOpenId: 42, bots: "ou_boss_helper" };
    expect(handler().ownerIds(app, "owner")).toEqual(empty);
    // A bot entry the schema would refuse is left out; a `userId` that is not a string is nobody's, not the owner's.
    section().lark = { ownerOpenId: "ou_boss", bots: [null, 5, "ou_x", { ownerOpenId: 7 }, { ownerOpenId: "ou_a", userId: 9 }, { ownerOpenId: "ou_b", userId: null }, { ownerOpenId: "ou_c" }] };
    expect(handler().ownerIds(app, "owner")).toEqual({ primary: "ou_boss", extra: ["ou_c"] });
    expect(handler().ownerIds(app, "wang")).toEqual(empty);
  });
});

describe("isSyntheticOwnerMessage：代发署名", () => {
  const signatures = [DEFAULT_SIGNATURE, "由助理代回", " 由助理代回 \n", "", "   "];
  const texts = (sig: string) => {
    const s = sig.trim();
    return ["本人答复", "", `答复${s}`, `答复\n\n${s}`, `答复${s}\n\n `, `${s}答复`, `引用：“${s}”之后本人补充`, `答复\n\n${DEFAULT_SIGNATURE}`, `答复\n\n由助理`];
  };

  it("飞书开着和关着，默认、自定义、空署名下两种读法都和改前相同", () => {
    for (const off of [false, true]) {
      setDisabledModules(off ? ["lark"] : []);
      for (const sig of signatures) {
        testLarkConfig(app).commands.signature = sig;
        for (const text of texts(sig)) for (const markAt of ["anywhere", "end"] as const) {
          const expected = beforeSigned(app, text, markAt);
          expect(handler().isSyntheticOwnerMessage(app, { text, markAt }), `${off ? "关" : "开"} ${JSON.stringify(sig)} ${JSON.stringify(text)} ${markAt}`).toBe(expected);
          if (markAt === "anywhere") expect(handler().isSyntheticOwnerMessage(app, { text })).toBe(expected);
        }
      }
    }
  });

  it("配置了非默认署名后按配置的署名，旧的默认署名不再算代发；署名设成空就都不算", () => {
    testLarkConfig(app).commands.signature = "由助理代回";
    expect(handler().isSyntheticOwnerMessage(app, { text: "已收到，由助理代回" })).toBe(true);
    expect(handler().isSyntheticOwnerMessage(app, { text: `已收到\n\n${DEFAULT_SIGNATURE}` })).toBe(false);
    testLarkConfig(app).commands.signature = "";
    expect(handler().isSyntheticOwnerMessage(app, { text: `已收到\n\n${DEFAULT_SIGNATURE}`, markAt: "end" })).toBe(false);
  });

  it("原始段缺失或写错：用默认署名，不当成空署名", () => {
    const signed = `已收到\n\n${DEFAULT_SIGNATURE}`;
    for (const value of [undefined, null, "x", 42, []]) {
      if (value === undefined) delete section().lark;
      else section().lark = value;
      expect(handler().isSyntheticOwnerMessage(app, { text: signed })).toBe(true);
      expect(handler().isSyntheticOwnerMessage(app, { text: signed, markAt: "end" })).toBe(true);
      expect(handler().isSyntheticOwnerMessage(app, { text: "本人答复" })).toBe(false);
    }
    for (const commands of [undefined, null, "x", [], {}, { signature: 42 }, { signature: null }]) {
      section().lark = commands === undefined ? {} : { commands };
      expect(handler().isSyntheticOwnerMessage(app, { text: signed })).toBe(true);
      expect(handler().isSyntheticOwnerMessage(app, { text: "本人答复", markAt: "end" })).toBe(false);
    }
  });
});
