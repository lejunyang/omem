/**
 * The part of Figma's Plugin API this plugin uses, written by hand from the official reference
 * (developers.figma.com/docs/plugins/api) instead of depending on `@figma/plugin-typings`. Only what
 * the code touches is here, and only as loosely as the code needs it; see the README for which calls
 * were not run against a real Figma.
 */

export type RGB = { r: number; g: number; b: number };
export type RGBA = RGB & { a: number };
export type SolidPaint = { type: "SOLID"; color: RGB; opacity?: number; visible?: boolean; boundVariables?: Record<string, unknown> };
export type Paint = SolidPaint | { type: string; visible?: boolean };
export type Effect = { type: "DROP_SHADOW" | "INNER_SHADOW"; color: RGBA; offset: { x: number; y: number }; radius: number; spread?: number; visible: boolean; blendMode: "NORMAL" };
export type FontName = { family: string; style: string };
export type Annotation = { label?: string; labelMarkdown?: string; properties?: { type: string }[]; categoryId?: string };
export type ExportSettings =
  | { format: "JSON_REST_V1" }
  | { format: "PNG" | "JPG"; constraint?: { type: "SCALE" | "WIDTH" | "HEIGHT"; value: number } }
  | { format: "SVG" };

export interface Variable { id: string; key: string; name: string }

export interface BaseNode {
  readonly id: string;
  name: string;
  readonly type: string;
  readonly parent: BaseNode | null;
  readonly removed?: boolean;
  remove(): void;
}
export interface SceneNode extends BaseNode {
  x: number;
  y: number;
  readonly width: number;
  readonly height: number;
  visible: boolean;
  opacity?: number;
  resize?(width: number, height: number): void;
  exportAsync(settings: ExportSettings): Promise<Uint8Array | Record<string, unknown>>;
  setBoundVariable?(field: string, variable: Variable | null): void;
  annotations?: ReadonlyArray<Annotation>;
  // Frames, shapes and texts.
  fills?: ReadonlyArray<Paint>;
  strokes?: ReadonlyArray<Paint>;
  strokeWeight?: number;
  cornerRadius?: number;
  effects?: ReadonlyArray<Effect>;
  clipsContent?: boolean;
  layoutMode?: "NONE" | "HORIZONTAL" | "VERTICAL";
  layoutWrap?: "NO_WRAP" | "WRAP";
  itemSpacing?: number;
  paddingTop?: number;
  paddingRight?: number;
  paddingBottom?: number;
  paddingLeft?: number;
  primaryAxisAlignItems?: "MIN" | "CENTER" | "MAX" | "SPACE_BETWEEN";
  counterAxisAlignItems?: "MIN" | "CENTER" | "MAX" | "BASELINE";
  primaryAxisSizingMode?: "FIXED" | "AUTO";
  counterAxisSizingMode?: "FIXED" | "AUTO";
  layoutSizingHorizontal?: "FIXED" | "HUG" | "FILL";
  layoutSizingVertical?: "FIXED" | "HUG" | "FILL";
  children?: ReadonlyArray<SceneNode>;
  appendChild?(child: SceneNode): void;
  // Texts.
  characters?: string;
  fontName?: FontName | symbol;
  fontSize?: number | symbol;
  lineHeight?: { value: number; unit: "PIXELS" } | { unit: "AUTO" } | symbol;
  textAlignHorizontal?: "LEFT" | "CENTER" | "RIGHT" | "JUSTIFIED";
  textAutoResize?: "NONE" | "WIDTH_AND_HEIGHT" | "HEIGHT" | "TRUNCATE";
  // Instances.
  componentProperties?: Record<string, { type: "BOOLEAN" | "TEXT" | "INSTANCE_SWAP" | "VARIANT"; value: string | boolean }>;
  setProperties?(props: Record<string, string | boolean>): void;
}
export interface ComponentNode extends SceneNode { createInstance(): SceneNode; variantProperties?: Record<string, string> | null }
export interface ComponentSetNode extends SceneNode { defaultVariant: ComponentNode; children: ReadonlyArray<ComponentNode> }
export interface PageNode extends BaseNode {
  readonly type: "PAGE";
  readonly children: ReadonlyArray<SceneNode>;
  selection: ReadonlyArray<SceneNode>;
  appendChild(child: SceneNode): void;
  loadAsync(): Promise<void>;
  findAll?(test: (n: SceneNode) => boolean): SceneNode[];
}
export interface DocumentNode { readonly name: string; readonly children: ReadonlyArray<PageNode> }

export interface PluginAPI {
  readonly root: DocumentNode;
  readonly currentPage: PageNode;
  /** Only for plugins published privately to an organization with `enablePrivatePluginApi` in the manifest. */
  readonly fileKey?: string;
  readonly editorType?: string;
  setCurrentPageAsync(page: PageNode): Promise<void>;
  createPage(): PageNode;
  createFrame(): SceneNode;
  createText(): SceneNode;
  createRectangle(): SceneNode;
  createEllipse(): SceneNode;
  createNodeFromSvg(svg: string): SceneNode;
  importComponentByKeyAsync(key: string): Promise<ComponentNode>;
  importComponentSetByKeyAsync(key: string): Promise<ComponentSetNode>;
  loadFontAsync(font: FontName): Promise<void>;
  getNodeByIdAsync(id: string): Promise<BaseNode | null>;
  commitUndo(): void;
  base64Encode(data: Uint8Array): string;
  notify(message: string, options?: { timeout?: number; error?: boolean }): void;
  readonly viewport: { scrollAndZoomIntoView(nodes: ReadonlyArray<SceneNode>): void };
  readonly variables: {
    importVariableByKeyAsync(key: string): Promise<Variable>;
    getVariableByIdAsync(id: string): Promise<Variable | null>;
    setBoundVariableForPaint(paint: SolidPaint, field: "color", variable: Variable): SolidPaint;
  };
  readonly clientStorage: { getAsync(key: string): Promise<unknown>; setAsync(key: string, value: unknown): Promise<void>; deleteAsync(key: string): Promise<void> };
  showUI(html: string, options?: { width?: number; height?: number; title?: string; themeColors?: boolean }): void;
  readonly ui: { postMessage(message: unknown): void; onmessage: ((message: unknown) => void) | undefined };
  on(event: "selectionchange" | "currentpagechange" | "close", callback: () => void): void;
  closePlugin(message?: string): void;
}
