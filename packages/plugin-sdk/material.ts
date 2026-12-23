/**
 * Processing material on its way into omem (docs/v2/context/capture-privacy.md 第 5 节): leave it out, narrow who it is
 * for, cover parts of it, label it. A filter sees the new pieces of one batch and nothing else of anyone's.
 */
export type MaterialKind =
  /** Messages of a chat, one piece each. */
  | "chat"
  /** Documents and uploaded files. */
  | "doc"
  /** Web pages and clips. */
  | "web"
  | "event"
  /** Minutes and meeting records. */
  | "meeting"
  /** Text someone pasted or asked to keep. */
  | "note";
/** collect: before it is stored; share: before what is in someone's own space goes to a team's. */
export type MaterialMoment = "collect" | "share";
export type MaterialPower = "skip" | "store" | "scope" | "redact" | "text" | "tags";
export type MaterialPiece = { id: string; text: string; sender?: string; at?: string };
export type MaterialBatch = {
  moment: MaterialMoment;
  kind: MaterialKind;
  /** Where it comes from: `lark`, `web`, `upload`, `clip`, `text`, `onebot`, or a plugin's platform. */
  from: string;
  /** Whether it goes into a team's space; else it stays in someone's own. */
  team: boolean;
  title: string;
  url?: string;
  items: MaterialPiece[];
};
/** Positions in the piece's text, as string indexes. omem covers them: “［已隐去：薪资］”. */
export type MaterialSpan = { start: number; end: number; label: string };
export type MaterialVerdict = {
  id: string;
  /** skip: not kept; store: kept and searchable, not digested. */
  keep?: "skip" | "store";
  scope?: "private" | "mine" | "team";
  redact?: MaterialSpan[];
  /** The text to keep instead. Needs its own permission. */
  text?: string;
  tags?: string[];
  /** Shown to whoever the material belongs to; say why, not what it says. */
  reason?: string;
};
export type MaterialFilterContext = {
  signal: AbortSignal;
  /** The owner's values of this plugin's settings. */
  settings: Record<string, unknown>;
};
export type MaterialFilter = {
  id: string;
  label: string;
  kinds: MaterialKind[];
  moments: MaterialMoment[];
  /** What its answers may do; also in the manifest's `permissions.material`, which the owner sees when trusting it. */
  can: MaterialPower[];
  /** When it does not answer: hold waits, pass keeps the material and looks at it later. Only labels: pass; else hold. The owner may change it. */
  onError?: "hold" | "pass";
  /** One answer per item, by id. At most 5 seconds a batch. */
  check(ctx: MaterialFilterContext, batch: MaterialBatch): Promise<MaterialVerdict[]> | MaterialVerdict[];
};
