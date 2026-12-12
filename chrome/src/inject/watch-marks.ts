// 页面上观察的标记（设计稿 overlay-agent 里被观察的那一块）：每个观察这一页的任务，一个虚线框加一个小胶囊（标签 + 状态点）。
// 后台（background/watch/watch-marks.ts）在侧边栏开着时（或管理页打开了“侧边栏关着也显示”）把这一页的任务交过来，侧边栏关了就清掉。
// ISOLATED world 的内容脚本，用 overlay-kit 画：宿主是 omem-watch-marks，截图时一律藏（data-capture="hide"，选择、录制、诊断的截图都不带），
// 录制和「选择」按宿主的 omem- 前缀认出来，点在上面的不记、不选。点胶囊在侧边栏里定位到那一条。
import type { WatchLocator } from "../shared/watch/watch-task";
import { createOverlay, type FollowHandle, markRegion } from "./overlay/overlay-kit";
import { locateWatchElement } from "./overlay/watch-locator";

export interface WatchMark {
  id: string;
  label: string;
  locator: WatchLocator;
  dot: "ok" | "warn" | "danger" | "muted";
  /** 胶囊的悬停说明：条件那句话和状态 */
  title: string;
}

interface WatchMarksApi {
  set(marks: WatchMark[]): number;
}

declare global {
  interface Window {
    __omemWatchMarks?: WatchMarksApi;
  }
}

if (!window.__omemWatchMarks) window.__omemWatchMarks = createMarks();

function createMarks(): WatchMarksApi {
  const overlay = createOverlay({ name: "omem-watch-marks" });
  let marks: WatchMark[] = [];
  const drawn = new Map<string, { element: Element; handle: FollowHandle; key: string }>();
  let observer: MutationObserver | null = null;
  let timer = 0;

  /** 找得到的画上，找不到的（元素还没加载出来、被网页换掉了）等页面有变化时再找；找不到的不画，不猜位置。 */
  function draw(): number {
    for (const [id, entry] of drawn) {
      const mark = marks.find((item) => item.id === id);
      const key = mark ? JSON.stringify(mark) : "";
      if (!mark || !entry.element.isConnected || entry.key !== key) {
        entry.handle.destroy();
        drawn.delete(id);
      }
    }
    for (const mark of marks) {
      if (drawn.has(mark.id)) continue;
      const element = locateWatchElement(document, mark.locator);
      if (!element) continue;
      const handle = markRegion(overlay, element, `观察 · ${mark.label}`, {
        icon: "watch",
        dot: () => mark.dot,
        title: `${mark.title} · 在侧边栏里看`,
        onClick: () => void chrome.runtime.sendMessage({ type: "omem-watch:open-side", focus: mark.id }).catch(() => undefined)
      });
      drawn.set(mark.id, { element, handle, key: JSON.stringify(mark) });
    }
    if (marks.length) overlay.mount();
    else overlay.unmount();
    return drawn.size;
  }

  function schedule(): void {
    clearTimeout(timer);
    timer = window.setTimeout(draw, 400);
  }

  return {
    set(next) {
      marks = Array.isArray(next) ? next.slice(0, 20) : [];
      const count = draw();
      if (marks.length && !observer) {
        // 网页晚到的内容、单页应用换了区块：有变化时重找。自己的宿主在 documentElement 下，变化也会触发，有 400ms 的合并。
        observer = new MutationObserver((records) => {
          if (records.every((record) => record.target === overlay.host || overlay.host.contains(record.target as Node))) return;
          schedule();
        });
        observer.observe(document.body ?? document.documentElement, { childList: true, subtree: true, characterData: true });
      }
      if (!marks.length) {
        observer?.disconnect();
        observer = null;
        clearTimeout(timer);
      }
      return count;
    }
  };
}
