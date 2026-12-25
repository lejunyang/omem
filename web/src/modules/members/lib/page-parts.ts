import { onBeforeUnmount, onMounted, ref, watch, type Ref } from "vue";

/**
 * 账号页的目录（ui/PageNav.vue）：各块自己决定有没有东西可显示，所以从渲染出来的标题读，不另维护一份清单。`[data-group]` 是一组，
 * 组里的 `.section-title` 是一块；标题太长时用 `data-nav` 写目录里的短名。读到哪一块跟着滚动标出来。
 */
export type PartGroup = { id: string; title: string; items: { id: string; title: string }[] };
const HEADINGS = ".section-title, #set-notify-outlets .set-title";

export function usePageParts(root: Ref<HTMLElement | undefined>) {
  const groups = ref<PartGroup[]>([]), active = ref("");
  const at = new Map<string, HTMLElement>();
  let timer = 0, frame = 0, holdUntil = 0;

  function mark() {
    frame = 0;
    if (Date.now() < holdUntil) return;
    let now = "";
    for (const [id, el] of at) if (!now || el.getBoundingClientRect().top <= innerHeight * 0.3) now = id;
    active.value = now;
  }
  function read() {
    at.clear();
    const next: PartGroup[] = [];
    for (const g of root.value?.querySelectorAll<HTMLElement>("[data-group]") ?? []) {
      const items: PartGroup["items"] = [];
      for (const h of g.querySelectorAll<HTMLElement>(HEADINGS)) {
        const title = h.dataset.nav ?? h.textContent?.trim();
        // 卡片里面的小标题是那一块自己的；通知出口的标题在卡片上。
        if (!title || at.has(title) || (h.matches(".section-title") && h.closest(".card"))) continue;
        at.set(title, h);
        items.push({ id: title, title });
      }
      if (items.length) next.push({ id: g.dataset.group!, title: g.dataset.group!, items });
    }
    if (JSON.stringify(next) !== JSON.stringify(groups.value)) groups.value = next;
    mark();
  }
  const seen = new MutationObserver(() => { clearTimeout(timer); timer = window.setTimeout(read, 100); });
  watch(root, (el) => {
    seen.disconnect();
    if (!el) { at.clear(); groups.value = []; return; }
    seen.observe(el, { childList: true, subtree: true });
    read();
  }, { flush: "post" });

  const onScroll = () => { frame ||= requestAnimationFrame(mark); };
  onMounted(() => document.addEventListener("scroll", onScroll, { capture: true, passive: true }));
  onBeforeUnmount(() => {
    seen.disconnect();
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    document.removeEventListener("scroll", onScroll, { capture: true });
  });

  function jump(id: string) {
    active.value = id;
    // 滚过去的一路上不改标记；页尾几块滚不到顶上，标的仍是点的那一块。
    holdUntil = Date.now() + 900;
    at.get(id)?.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  }
  return { groups, active, jump };
}
