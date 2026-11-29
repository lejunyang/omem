import type { WatchLocator } from "../shared/watch-task.ts";
import { watchUrl } from "../shared/watch-task.ts";
import { fingerprintWatchText } from "../shared/watch-text.ts";
import { locateWatchElement } from "./watch-locator.ts";

export type WatchPageAction = "read" | "highlight";

/** 只在隔离世界留下入口，网页脚本拿不到；完整原文也留在这个世界里。 */
(self as typeof self & { __omemWatch?: typeof runWatch }).__omemWatch = runWatch;

async function runWatch(locator: WatchLocator, action: WatchPageAction, url: string) {
  if (watchUrl(location.href) !== url) return null;
  const element = locateWatchElement(document, locator);
  if (!element) return null;
  if (action === "highlight") {
    element.scrollIntoView({ block: "center", inline: "nearest" });
    element.animate([{ outline: "3px dashed #2563eb", outlineOffset: "3px" }, { outline: "3px dashed #2563eb", outlineOffset: "3px" }], { duration: 1600 });
    return true;
  }
  const text = element instanceof HTMLElement ? element.innerText : element.textContent ?? "";
  return fingerprintWatchText(text);
}
