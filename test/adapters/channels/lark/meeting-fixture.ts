import { afterEach } from "vitest";
import { rmSync } from "node:fs";
import { setLarkCliForTests } from "../../../../src/adapters/channels/lark/lark-cli.ts";
import { resetMeetingsForTests, setMeetingConsumerForTests } from "../../../../src/adapters/channels/lark/lark-meetings.ts";
import { setLarkClient } from "../../../../src/adapters/channels/lark/messages/lark-send.ts";
import { resetMeetingAnswersForTests } from "../../../../src/loops/intake/meeting-answers.ts";
import type { Condition } from "../../../../src/loops/rules/types.ts";
import { testApp, testLarkConfig } from "../../../helpers.ts";

export const apps: Awaited<ReturnType<typeof testApp>>[] = [];
afterEach(() => {
  setLarkClient(null);
  setLarkCliForTests(null);
  setMeetingConsumerForTests(null);
  resetMeetingsForTests();
  resetMeetingAnswersForTests();
  for (const app of apps.splice(0)) { app.db.close(); rmSync(app.home, { recursive: true, force: true }); }
});

export const at = (min: number) => String(Date.parse("2026-10-28T02:00:00Z") + min * 60_000);
export const joined = (id: string, people: [string, string][]) => ({ event_id: id, event_type: "participant_joined", event_time: at(0), payload: { participant_joined_items: people.map(([pid, name]) => ({ participant: { id: pid, name } })) } });
export const confirmAt30: Condition = { field: "meeting.participantCount", op: "gte", value: "30" };

/** A fake Feishu: the main bot's API calls and cards, and the owner's lark-cli. */
export async function setup() {
  const app = await testApp();
  apps.push(app);
  testLarkConfig(app).appId = "cli_main";
  testLarkConfig(app).ownerOpenId = "ou_owner";
  const calls: { method: string; url: string; data?: any; params?: any }[] = [];
  const cards: any[] = [];
  const botEvents: any[][] = [];
  setLarkClient(
    {
      request: async (o: any) => {
        calls.push(o);
        if (o.url.endsWith("/bots/events")) return { code: 0, data: { events: botEvents.shift() ?? [], page_token: `p${calls.length}`, has_more: false } };
        return { code: 0, data: {} };
      },
      im: { message: { create: async (p: any) => (cards.push(p), { code: 0, data: { message_id: `om_card${cards.length}` } }) } },
    },
    "ou_bot",
    "小助理",
  );
  // The owner's view of who is in the meeting (lark-cli, user identity).
  setLarkCliForTests(async (args) => {
    if (args[0] === "vc" && args[1] === "+meeting-events") return { ok: true, data: { events: [joined("e0", [["ou_owner", "我"], ["ou_a", "小王"], ["ou_b", "小李"]])], page_token: "u1" } };
    return { ok: true, data: {} };
  });
  return { app, calls, cards, botEvents };
}
