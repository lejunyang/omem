/**
 * The shared shapes of the interface-design work (docs/v2/loops/ui-design.md): a design spec as it is read
 * from `library/_uidesign/<name>/`, a page (or a Figma frame) read as a tree with its computed styles,
 * and a finding. The checkers are pure functions over these; nothing here touches the database.
 */

import type { ProbeNode, Tokens } from "../../../packages/plugin-sdk/probe.ts";

/** A page probe and a spec's tokens are shared with plugins (packages/plugin-sdk/probe.ts). */
export type { Probe, ProbeNode, ProbeSource, Tokens } from "../../../packages/plugin-sdk/probe.ts";

/** A style override of a library component the project allows (checked as expected, not reported). */
export type ComponentOverride = { where: string; props: Record<string, string | number>; reason?: string };

/**
 * components.yaml: a library component and how it maps between Figma and code, or (`kind: custom`) a
 * block the project draws itself, with the sizes that make it recognizable.
 */
export type ComponentEntry = {
  name: string;
  kind?: "library" | "custom";
  figma?: { key?: string; names?: string[] };
  code?: { import?: string; component?: string; classPrefix?: string; path?: string };
  /** Figma variant property → its values → the prop / class that says the same in code. */
  variants?: Record<string, Record<string, { prop?: string; value?: string | number | boolean; class?: string }>>;
  use?: string;
  /** What should have been this component: “原生 button”, “带点击的 div”. */
  insteadOf?: string[];
  overrides?: ComponentOverride[];
  /** A custom block's key sizes, compared against its sample. */
  key?: Record<string, number | number[] | string>;
  sample?: string;
};

export type RuleId = "token-color" | "spacing-scale" | "font-scale" | "raw-control" | "component-override" | "text-overflow" | "contrast" | "pattern-consistency";
export type RuleLevel = "error" | "warn" | "off";
export type RuleSetting = { id: RuleId; level: RuleLevel; allow?: number[]; min?: number };
/** A finding the people decided to live with: where, why, who. */
export type RuleException = { rule: RuleId; page?: string; selector?: string; file?: string; reason: string; by?: string; at?: string };
/** Lengths in px, color per channel. */
export type Tolerance = { length: number; fontSize: number; lineHeight: number; color: number; radius: number };

/** patterns/<id>.md: a kind of page, what it is made of and the states it has. */
export type Pattern = { id: string; title: string; when?: string; components?: string[]; states?: string[]; key?: Record<string, number | string>; sample?: string; body: string };

/** One spec with what it inherits already merged in (`extends` in rules.yaml). */
export type Spec = {
  name: string;
  extends?: string;
  tokens: Tokens;
  components: ComponentEntry[];
  patterns: Pattern[];
  rules: RuleSetting[];
  exceptions: RuleException[];
  /**
   * Class-name prefixes that belong to the component library (rules.yaml `libraryClasses`, plus each
   * library component's `code.classPrefix`): a page element carrying one is the library's own, so the
   * page check leaves its colors, spacing and font sizes alone.
   */
  libraryClasses?: string[];
  tolerance: Tolerance;
  /** README.md: scope, themes, the soft rules a model judges from a screenshot. */
  readme: string;
};

export const DEFAULT_TOLERANCE: Tolerance = { length: 2, fontSize: 1, lineHeight: 2, color: 4, radius: 2 };

export type FindingLayer = "source" | "rule" | "component" | "style" | "relation" | "size";
/** `design`: the page may be right and the design or the spec is what needs to change. */
export type FindingLevel = "error" | "warn" | "design";
export type Finding = {
  id: string;
  /** A rule id, or `compare.<layer>.<property>` for a comparison against a baseline. */
  rule: string;
  layer: FindingLayer;
  level: FindingLevel;
  node?: string;
  file?: string;
  line?: number;
  expected?: string;
  actual?: string;
  delta?: number;
  /** The suggested change, such as the token to use. */
  fix?: string;
  shot?: string;
  status: "open" | "fixed" | "ignored";
  note?: string;
};
