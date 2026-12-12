/**
 * What a page probe and a spec's tokens look like (docs/v2/loops/ui-design.md): a page, or a Figma frame, read
 * as a tree with its computed styles, and the values a color, a spacing or a type size may take. Plugins
 * build them (plugins/figma) and hand a probe to `ctx.saveProbe`; the host's design module checks them.
 * No imports here, so the host and plugins can share these without either importing the other.
 */

/** tokens.json: the values a color, a spacing or a type size may take. A color token has one value per theme. */
export type Tokens = {
  version: 1;
  modes?: string[];
  color: Record<string, string | Record<string, string>>;
  space: number[];
  radius: number[];
  font: { size: number[]; weight: number[]; lineHeight?: Record<string, number> };
  shadow?: Record<string, string>;
  /**
   * Figma variable keys of tokens, for drawing in Figma with variables bound (the Figma plugin): a color
   * by `color.<name>`, a step by `space.<n>`, `radius.<n>`, `fontSize.<n>`.
   */
  figmaVars?: Record<string, string>;
  /** Where the tokens came from, for the next import. */
  source?: { figma?: { file: string; collections?: string[] }; syncedAt?: string };
};

/** A node of a page, or of a Figma frame, with the styles that were computed for it. Lengths in px. */
export type ProbeNode = {
  id: string;
  /** A selector that finds it again (a Figma node id for a frame). */
  sel: string;
  tag: string;
  text?: string;
  /** The library component or custom block it was recognized as (components.yaml). */
  comp?: { name: string; variants?: Record<string, string>; custom?: boolean };
  /** x, y, width, height, relative to the parent's content box. */
  box: [number, number, number, number];
  style: {
    color?: string;
    bg?: string;
    fontSize?: number;
    fontWeight?: number;
    lineHeight?: number;
    radius?: number;
    border?: string;
    shadow?: string;
    opacity?: number;
    dir?: "row" | "column";
    gap?: number;
    /** top, right, bottom, left */
    pad?: [number, number, number, number];
    align?: string;
    justify?: string;
  };
  /** file:line, when the page can tell. */
  src?: string;
  /** Its text is cut off (it overflows its box) and there is no ellipsis to say so. */
  clipped?: boolean;
  /** The layer's own name (a Figma node). */
  name?: string;
  /** Design variables bound to its properties, by the `style` key they set (`bg`, `gap`, `pad`, `fontSize`…): the variable's name, or its id when the name is unknown. */
  vars?: Record<string, string>;
  /** Children left out (a depth or size limit), when there were some. */
  more?: number;
  children: ProbeNode[];
};
export type ProbeSource = "browser" | "server" | "figma";
export type Probe = {
  source: ProbeSource; url: string; viewport: [number, number]; dpr: number; scene?: string; at: string; root: ProbeNode; shot?: string;
  /** What the snapshot left out or could not read (a node or depth limit, a cross-origin frame), when anything. */
  note?: string;
};
