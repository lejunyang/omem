/**
 * The change a tour explains, read out of `git diff`: each file's changed blocks with their lines on
 * both sides. What must be right whoever wrote the tour is decided here, not by the model: whether
 * every changed line is explained or set aside, and whether code said to be moved really was.
 */
export type Patch = { space: string; patch: string };
/** Lines taken out and put in at one place. Without added lines `newEnd` is `newStart - 1`. */
export type Block = { oldStart: number; oldEnd: number; newStart: number; newEnd: number; added: string[]; removed: string[] };
export type FileChange = {
  space: string;
  /** After the change; before it for a deleted file. */
  path: string;
  oldPath: string | null;
  status: "modified" | "added" | "deleted" | "renamed";
  binary: boolean;
  blocks: Block[];
  add: number;
  rm: number;
};
/** Lines of a file as the tour names them: after the change, or before it (`side: "old"`, taken-out code). Without lines: the whole file. */
export type Range = { space: string; file: string; start?: number; end?: number; side?: "old" };

const ESCAPES: Record<string, number> = { n: 10, t: 9, r: 13, b: 8, f: 12, v: 11, a: 7, '"': 34, "\\": 92 };
/** A path as Git prints it: C-quoted (octal bytes for non-ASCII) when it has to be. */
export function gitPath(p: string): string {
  if (p.length < 2 || !p.startsWith('"') || !p.endsWith('"')) return p;
  const bytes: number[] = [];
  const body = p.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") { bytes.push(...Buffer.from(body[i], "utf8")); continue; }
    const octal = /^[0-7]{1,3}/.exec(body.slice(i + 1))?.[0];
    if (octal) { bytes.push(parseInt(octal, 8)); i += octal.length; }
    else { bytes.push(ESCAPES[body[i + 1]] ?? body.charCodeAt(i + 1)); i += 1; }
  }
  return Buffer.from(bytes).toString("utf8");
}
const side = (s: string) => {
  const p = gitPath(s.replace(/\t$/, ""));
  return p === "/dev/null" ? null : p.replace(/^[ab]\//, "");
};
/** `a/x b/y` of a header nothing else names the file in (only its mode changed, an empty file). */
function headPath(head: string): string {
  const quoted = /("(?:[^"\\]|\\.)*")$/.exec(head)?.[1];
  if (quoted) return side(quoted)!;
  const half = (head.length - 1) / 2;
  if (Number.isInteger(half) && head[half] === " " && head.slice(2, half) === head.slice(half + 3)) return head.slice(half + 3);
  return side(head.slice(head.lastIndexOf(" b/") + 1)) ?? head;
}

export function fileChanges(patches: Patch[]): FileChange[] {
  return patches.flatMap(({ space, patch }) => patch.split(/^diff --git /m).slice(1).map((chunk) => {
    const lines = chunk.split("\n");
    const file: FileChange = { space, path: "", oldPath: null, status: "modified", binary: false, blocks: [], add: 0, rm: 0 };
    let before: string | null | undefined, after: string | null | undefined;
    let block: Block | null = null;
    let o = 0, n = 0, oldLeft = 0, newLeft = 0;
    for (const line of lines.slice(1)) {
      if (oldLeft > 0 || newLeft > 0) {
        // “\ No newline at end of file” belongs to no side.
        if (line.startsWith("\\")) continue;
        const kind = line[0];
        if (kind === "+" || kind === "-") {
          if (!block) file.blocks.push(block = { oldStart: o, oldEnd: o - 1, newStart: n, newEnd: n - 1, added: [], removed: [] });
          if (kind === "+") { block.added.push(line.slice(1)); block.newEnd = n++; newLeft--; file.add++; }
          else { block.removed.push(line.slice(1)); block.oldEnd = o++; oldLeft--; file.rm++; }
        } else { block = null; o++; n++; oldLeft--; newLeft--; }
        continue;
      }
      block = null;
      let m: RegExpExecArray | null;
      if ((m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line))) {
        oldLeft = Number(m[2] ?? 1);
        newLeft = Number(m[4] ?? 1);
        // A side without lines names the line before it.
        o = Number(m[1]) + (oldLeft ? 0 : 1);
        n = Number(m[3]) + (newLeft ? 0 : 1);
      } else if (line.startsWith("new file mode")) file.status = "added";
      else if (line.startsWith("deleted file mode")) file.status = "deleted";
      else if ((m = /^(?:rename|copy) from (.+)$/.exec(line))) { file.status = "renamed"; before = gitPath(m[1]); }
      else if ((m = /^(?:rename|copy) to (.+)$/.exec(line))) after = gitPath(m[1]);
      else if (line.startsWith("--- ")) before ??= side(line.slice(4));
      else if (line.startsWith("+++ ")) after ??= side(line.slice(4));
      else if (/^Binary files .* differ$/.test(line) || line === "GIT binary patch") file.binary = true;
    }
    file.path = after ?? before ?? headPath(lines[0]);
    file.oldPath = file.status === "renamed" ? before ?? null : null;
    return file;
  }));
}

/** The file of the change a tour means: its path, or `space/path` when several repositories changed. */
export function findFile(files: FileChange[], file: string, space?: string): FileChange | undefined {
  const name = file.trim().replace(/^\.\//, "");
  const here = space ? files.filter((f) => f.space === space) : files;
  const exact = here.filter((f) => `${f.space}/${f.path}` === name);
  const plain = exact.length ? exact : here.filter((f) => f.path === name);
  return plain.length === 1 ? plain[0] : undefined;
}

// ---- code nobody has to read closely, by rule ------------------------------------------------------

const GENERATED = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|osdk\.lock)$|\.min\.(js|css)$|\.(js|css)\.map$|(^|\/)__snapshots__\/.+\.snap$/i;
const MARKED = /@generated|\bDO NOT EDIT\b|\bgenerated (by|from)\b|(自动生成|由.{1,30}生成).{0,20}(不要|勿|请勿)/i;
export const isGenerated = (f: FileChange) => GENERATED.test(f.path) || f.blocks.some((b) => b.newStart <= 10 && b.added.slice(0, 10).some((l) => MARKED.test(l)));

/** A run of added lines that were taken out somewhere else in the same change, whatever their indentation. */
export type Moved = { to: Required<Omit<Range, "side">>; from: Required<Omit<Range, "side">> };
/** Shorter runs are everyday lines (a closing bracket, an import) that match by chance. */
const MOVED_LINES = 6;
export function movedCode(files: FileChange[]): Moved[] {
  const removed = files.flatMap((f) => f.blocks.filter((b) => b.removed.length >= MOVED_LINES).map((b) => ({ f, b, lines: b.removed.map((l) => l.trim()) })));
  const index = new Map<string, { at: number; i: number }[]>();
  removed.forEach((r, at) => r.lines.forEach((l, i) => {
    if (!l) return;
    const list = index.get(l);
    if (!list) index.set(l, [{ at, i }]);
    else if (list.length < 40) list.push({ at, i });
  }));
  const out: Moved[] = [];
  for (const f of files) for (const b of f.blocks) {
    const lines = b.added.map((l) => l.trim());
    for (let i = 0; i < lines.length;) {
      let best = { len: 0, at: 0, i: 0 };
      for (const c of (lines[i] && index.get(lines[i])) || []) {
        const from = removed[c.at].lines;
        let len = 0;
        while (i + len < lines.length && c.i + len < from.length && lines[i + len] === from[c.i + len]) len++;
        if (len > best.len) best = { len, at: c.at, i: c.i };
      }
      if (lines.slice(i, i + best.len).filter(Boolean).length < MOVED_LINES) { i++; continue; }
      const r = removed[best.at];
      out.push({
        to: { space: f.space, file: f.path, start: b.newStart + i, end: b.newStart + i + best.len - 1 },
        from: { space: r.f.space, file: r.f.oldPath ?? r.f.path, start: r.b.oldStart + best.i, end: r.b.oldStart + best.i + best.len - 1 },
      });
      i += best.len;
    }
  }
  return out;
}

const inside = (n: number, r: { start?: number; end?: number }) => r.start === undefined || (n >= r.start && n <= (r.end ?? r.start));
const lineNumbers = (start: number, lines: string[]) => lines.map((text, i) => ({ n: start + i, text }));

/** Whether what a range adds was moved here: nine in ten of its added lines that say anything. */
export function isMoved(f: FileChange, r: { start?: number; end?: number }, moved: Moved[]): boolean {
  if (f.status === "renamed" && !f.blocks.length) return true;
  const lines = f.blocks.flatMap((b) => lineNumbers(b.newStart, b.added)).filter((l) => l.text.trim() && inside(l.n, r));
  const here = moved.filter((m) => m.to.space === f.space && m.to.file === f.path);
  return lines.length > 0 && lines.filter((l) => here.some((m) => inside(l.n, m.to))).length >= lines.length * 0.9;
}

/** What the host sets aside by itself: files only moved, generated ones, ones without text to read. */
export type HostSkim = { space: string; file: string; reason: "moved" | "generated" | "binary" };
export const hostSkim = (files: FileChange[]): HostSkim[] => files.flatMap((f): HostSkim[] => {
  const reason = isGenerated(f) ? "generated" as const : f.status === "renamed" && !f.blocks.length ? "moved" as const : f.binary ? "binary" as const : null;
  return reason ? [{ space: f.space, file: f.path, reason }] : [];
});

// ---- every changed line belongs somewhere ----------------------------------------------------------

/** Whether a range touches what changed in the file (a range around taken-out code counts). */
export function touchesChange(f: FileChange, r: Range): boolean {
  if (r.start === undefined) return true;
  const end = r.end ?? r.start;
  return f.blocks.some((b) => r.side === "old"
    ? b.removed.length > 0 && b.oldStart <= end && b.oldEnd >= r.start!
    : b.added.length ? b.newStart <= end && b.newEnd >= r.start! : b.newStart >= r.start! && b.newStart - 1 <= end);
}

/** What a range changes, line by line with its sign: added lines, and the ones taken out where it is. Empty lines say nothing. */
export function changedLines(f: FileChange, r: Range): string[] {
  const end = r.end ?? r.start ?? Infinity, start = r.start ?? 0;
  return f.blocks.flatMap((b) => {
    if (r.side === "old") return lineNumbers(b.oldStart, b.removed).filter((l) => inside(l.n, r)).map((l) => `-${l.text}`);
    const added = lineNumbers(b.newStart, b.added).filter((l) => inside(l.n, r)).map((l) => `+${l.text}`);
    const here = added.length > 0 || (!b.added.length && b.newStart >= start && b.newStart - 1 <= end);
    return here ? [...b.removed.map((l) => `-${l}`), ...added] : [];
  }).filter((l) => l.slice(1).trim());
}

export type Coverage = { total: number; covered: number; missing: Range[] };
/**
 * What of the change `ranges` leave out. Added lines that say anything are counted one by one; code taken out goes
 * with the lines that replaced it, or with a range around the place it was taken from.
 */
export function coverage(files: FileChange[], ranges: Range[], moved: Moved[]): Coverage {
  const missing: Range[] = [];
  let total = 0, lost = 0;
  for (const f of files) {
    const mine = ranges.filter((r) => r.space === f.space && r.file === f.path);
    const whole = mine.some((r) => r.start === undefined);
    total += f.add + f.rm;
    if (whole) continue;
    if (!f.blocks.length) { missing.push({ space: f.space, file: f.path }); continue; }
    const now = mine.filter((r) => r.side !== "old"), was = mine.filter((r) => r.side === "old");
    const gone = moved.filter((m) => m.from.space === f.space && m.from.file === (f.oldPath ?? f.path));
    for (const b of f.blocks) {
      let left = 0;
      let run: Range | null = null;
      const said = b.added.filter((l) => l.trim());
      for (const { n, text } of lineNumbers(b.newStart, b.added)) {
        if (now.some((r) => inside(n, r))) { run = null; continue; }
        // An empty line between two pieces says nothing that could be left out.
        if (!text.trim()) continue;
        left++;
        if (run) run.end = n;
        else missing.push(run = { space: f.space, file: f.path, start: n, end: n });
      }
      lost += left;
      if (!b.removed.length || (said.length && left < said.length)) continue;
      const around = !said.length && now.some((r) => b.newStart >= r.start! && b.newStart - 1 <= (r.end ?? r.start!));
      const old = lineNumbers(b.oldStart, b.removed).filter((l) => l.text.trim() && !was.some((r) => inside(l.n, r)) && !gone.some((m) => inside(l.n, m.from)));
      if (around || !old.length) continue;
      lost += b.removed.length;
      // Named once: the lines put in its place are on the list already.
      if (!said.length) missing.push({ space: f.space, file: f.path, start: b.oldStart, end: b.oldEnd, side: "old" });
    }
  }
  return { total, covered: total - lost, missing };
}

export const rangeText = (r: Range, multi: boolean) =>
  `${multi ? `${r.space}/` : ""}${r.file}${r.start === undefined ? "" : `:${r.start}${r.end && r.end !== r.start ? `-${r.end}` : ""}${r.side === "old" ? "（删掉的，改动前的行号）" : ""}`}`;
