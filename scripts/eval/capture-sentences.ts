import type { App } from "../../src/core/app.ts";
import { tryJudge, type ToJudge } from "../../src/kernel/identity/capture/judge.ts";

/** One sentence and chats made up for it: who said what, and whether the sentence fits it (1) or not (0). */
export type Samples = { says: string; chats: { name: string; lines: [sender: string, text: string, fits: 0 | 1][] }[] }[];
/** `missed`: it fits, and the model was sure it does not; `wrong`: the other way round; `unsure`: neither, left to the person. */
export type Score = { fits: number; not: number; missed: string[]; wrong: string[]; unsure: string[] };

/** Asked as capture asks, a chat at a time (src/kernel/identity/capture/judge.ts); nothing is stored. */
export async function scoreSentences(app: App, samples: Samples): Promise<Record<string, Score>> {
  const out: Record<string, Score> = {};
  for (const { says, chats } of samples) {
    const score: Score = out[says] = { fits: 0, not: 0, missed: [], wrong: [], unsure: [] };
    for (const [n, { name, lines }] of chats.entries()) {
      const pieces = lines.map(([sender, text], i): ToJudge => ({ id: `${n}:${i}`, sender, text, about: { userId: "owner", channel: "eval", kind: "chat", target: name }, ask: [{ rule: "", name: "", says, hold: false }] }));
      const answers = await tryJudge(app, { userId: "owner", kind: "chat", title: name, pieces });
      lines.forEach(([sender, text, fits], i) => {
        const { yes, sure } = answers.get(`${n}:${i}`)!, line = `${name} · ${sender}：${text}（${Math.round(sure * 100)}%）`;
        score[fits ? "fits" : "not"]++;
        if (yes === null) score.unsure.push(line);
        else if (yes !== !!fits) score[fits ? "missed" : "wrong"].push(line);
      });
    }
  }
  return out;
}
