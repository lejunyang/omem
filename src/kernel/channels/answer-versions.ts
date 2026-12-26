import type { App } from "../../core/app.ts";
import { extensions } from "../modules/extension-points.ts";

/** 一条回答写了两版、都发出去了：哪一版更好。 */
export type AnswerVersion = "original" | "revised";

declare module "../modules/extension-points.ts" {
  interface ExtensionPoints {
    /**
     * 渠道在新版下面放两个按钮，点了交回写两版的环节（loops/chat/pair/pair-scout.ts）；谁能选由它判，不行就抛 HttpError。
     * `shown`：原回答和下面那行小字发出去了，没改成时用 `redraw` 把那行换掉。
     */
    answerVersions: {
      labels: Record<AnswerVersion, string>;
      prefer(app: App, userId: string | null, checkId: string, preferred: AnswerVersion): unknown;
      shown(app: App, runId: string, note: string, redraw: (note: string) => Promise<unknown>): void;
    };
  }
}

export const answerVersions = () => extensions("answerVersions")[0]!;
