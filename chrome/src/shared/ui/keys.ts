// shared/ui 组件里有逻辑的部分：键盘移动、下拉的筛选和弹层位置、胶囊的选择规则。
// 都是纯函数，组件只管把 DOM 事件交过来；单元测试在 keys.test.ts。

/** 输入法正在组字时的按键（中文输入法按回车选词）：这时的 Enter 不算提交。 */
export function isComposingKey(event: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean {
  return event.isComposing || event.keyCode === 229;
}

/**
 * 从 from 往 delta 方向找下一个能选的位置，到头绕回；全都不能选时返回 from。
 * from 为 -1（还没有高亮）时，往下从第一个开始找，往上从最后一个开始找。
 */
export function moveIndex(disabled: readonly boolean[], from: number, delta: 1 | -1): number {
  const n = disabled.length;
  if (!n) return -1;
  let i = from < 0 ? (delta > 0 ? -1 : n) : from;
  for (let k = 0; k < n; k++) {
    i = (i + delta + n) % n;
    if (!disabled[i]) return i;
  }
  return from;
}

/** 第一个 / 最后一个能选的位置（Home / End）；都不能选时 -1。 */
export function edgeIndex(disabled: readonly boolean[], edge: "first" | "last"): number {
  if (edge === "first") return disabled.findIndex((d) => !d);
  for (let i = disabled.length - 1; i >= 0; i--) if (!disabled[i]) return i;
  return -1;
}

/**
 * 横排的页签、导航、分段：左右（或上下）方向键前后移，到头绕回；Home / End 到头尾。
 * 返回要去的位置，不处理的键返回 null（调用方就不拦这个键）。
 */
export function rovingTarget(key: string, index: number, count: number, opts: { vertical?: boolean } = {}): number | null {
  if (count <= 0) return null;
  const next = opts.vertical ? "ArrowDown" : "ArrowRight";
  const prev = opts.vertical ? "ArrowUp" : "ArrowLeft";
  if (key === next) return (index + 1 + count) % count;
  if (key === prev) return (index - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

export interface SelectOption<V> {
  value: V;
  label: string;
  /** 跟在名字后面的灰字（“当前”“代理商”） */
  hint?: string;
  disabled?: boolean;
  /** 同一组的连续几项上方出一个组名 */
  group?: string;
}

/** 下拉的筛选：名字或灰字里含有输入的字（不分大小写）；空的时候全部。 */
export function filterOptions<V>(options: readonly SelectOption<V>[], query: string): SelectOption<V>[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter((o) => o.label.toLowerCase().includes(q) || (o.hint ?? "").toLowerCase().includes(q) || (o.group ?? "").toLowerCase().includes(q));
}

/** 没有筛选框时直接打字跳到名字以它开头的那项（700ms 内连着打算一个词）。 */
export function typeaheadIndex<V>(options: readonly SelectOption<V>[], typed: string): number {
  const q = typed.toLowerCase();
  return options.findIndex((o) => !o.disabled && o.label.toLowerCase().startsWith(q));
}

export interface PopoverPlace {
  top: number;
  left: number;
  width: number;
  /** 往上弹（下面放不下） */
  up: boolean;
  maxHeight: number;
}

/**
 * 下拉弹层放在哪：贴着触发按钮下沿，宽度至少和按钮一样、至少 minWidth，但不超过视口减去两边 8px；
 * 左边不超出视口；下面不够 220px 且上面更宽时往上弹。侧边栏只有 320 宽，所以宽度和左边都要夹住。
 */
export function placePopover(
  trigger: { top: number; bottom: number; left: number; width: number },
  viewport: { width: number; height: number },
  minWidth = 180
): PopoverPlace {
  const margin = 8;
  const width = Math.min(Math.max(trigger.width, minWidth), viewport.width - margin * 2);
  const left = Math.min(Math.max(margin, trigger.left), viewport.width - width - margin);
  const below = viewport.height - trigger.bottom - margin;
  const above = trigger.top - margin;
  const up = below < 220 && above > below;
  const maxHeight = Math.max(120, Math.min(320, up ? above : below));
  return { top: up ? trigger.top - 4 : trigger.bottom + 4, left, width, up, maxHeight };
}

/** 弹层按内容撑开后的实际宽度：左边夹回视口里（两边留 8px）。 */
export function fitLeft(left: number, width: number, viewportWidth: number): number {
  return Math.max(8, Math.min(left, viewportWidth - width - 8));
}

/**
 * 胶囊的选择规则：
 * - single（Mock 的维度取值）：点一个就选它；点已选的那个不变（维度总得有一个值），除非 allowEmpty。
 * - multi（可叠加的开关）：点一下加上，再点去掉，保持原来的顺序。
 */
export function nextChipValue<V>(mode: "single", current: V | null, clicked: V, allowEmpty?: boolean): V | null;
export function nextChipValue<V>(mode: "multi", current: readonly V[], clicked: V): V[];
export function nextChipValue<V>(mode: "single" | "multi", current: V | null | readonly V[], clicked: V, allowEmpty = false): V | null | V[] {
  if (mode === "multi") {
    const list = (current ?? []) as readonly V[];
    return list.includes(clicked) ? list.filter((v) => v !== clicked) : [...list, clicked];
  }
  if (current === clicked) return allowEmpty ? null : clicked;
  return clicked;
}
