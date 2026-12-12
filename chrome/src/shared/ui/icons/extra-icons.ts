// popup 和 DevTools 面板第二批用到、icons.ts 里还没有的几个图标（同样 24 格、描边 1.7）。
// 为什么单放一个文件：icons.ts 同时有别人在加图标，这批先放这里，UiExtraIcon 画；两边都稳定以后并进 icons.ts。
export const EXTRA_ICONS = {
  key: '<circle cx="7.5" cy="15.5" r="3.5"/><path d="M10 13l9-9M16 7l2.5 2.5M14 9l2 2"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18h2"/>',
  side: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M14 4v16"/>',
  pulse: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  filter: '<path d="M4 5h16l-6 7.5V19l-4 1.5v-8z"/>',
  more: '<circle cx="5" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.2" fill="currentColor" stroke="none"/>',
  up: '<path d="M6 15l6-6 6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.5v.4M12 17v.01"/>'
} as const;

export type ExtraIconName = keyof typeof EXTRA_ICONS;
