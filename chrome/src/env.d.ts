declare module "*.vue" {
  import type { DefineComponent } from "vue";

  const component: DefineComponent<object, object, unknown>;
  export default component;
}

// vite 的 ?raw：构建时把文件内容当字符串打进来。页面浮层（inject/overlay/overlay-tokens.ts）用它读 shared/ui/tokens.css，
// 和扩展其余界面用同一份 token，不另抄一份颜色。
declare module "*.css?raw" {
  const css: string;
  export default css;
}
