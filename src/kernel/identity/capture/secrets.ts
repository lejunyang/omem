import type { Config } from "../../../core/config.ts";
import type { SecretRule } from "../../config/materials.ts";
import type { MaterialKind, MaterialSpan } from "../../../../packages/plugin-sdk/material.ts";

/**
 * Passwords, keys, ID and bank card numbers in text (docs/v2/context/capture-privacy.md 5.4), told by fixed conditions
 * only: no model reads them for this. By default they are only labelled, since most of those in chats and documents
 * are test accounts meant to be used.
 */
export const SECRET_TAGS = { secret: "含账号或密钥", id: "含证件号", card: "含银行卡号" } as const;
type Secret = MaterialSpan & { tag: (typeof SECRET_TAGS)[keyof typeof SECRET_TAGS] };

/** Each: a pattern whose group 1 (else the whole match) is what is covered. */
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "私钥"],
  [/\b((?:AKIA|ASIA)[0-9A-Z]{16}|LTAI[0-9A-Za-z]{12,26}|AKID[0-9A-Za-z]{16,40}|AIza[0-9A-Za-z_-]{35})\b/g, "访问密钥"],
  [/\b((?:ghp|gho|ghu|ghs|ghr|glpat|npm|xox[abprs])[_-][0-9A-Za-z-]{16,}|github_pat_\w{30,}|sk-[0-9A-Za-z_-]{20,}|eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,})/g, "令牌"],
  [/(?:密码|口令|password|passwd|pwd)["'”]?[ \t]*(?:[:：=]|是|为)[ \t]*["'“]?([^\s"'“”，。；,;、<>\u4e00-\u9fff]{4,128})/gi, "密码"],
  [/(?:access[_-]?key|secret|api[_-]?key|app[_-]?secret|token|密钥)(?:[_-]?(?:id|key))?["'”]?[ \t]*[:：=][ \t]*["'“]?([0-9A-Za-z_\-./+=]{12,512})/gi, "密钥"],
];
/** The two digits checks: a mainland ID number's last character, and Luhn for bank cards. */
const idNumber = (s: string) => {
  const month = Number(s.slice(10, 12)), day = Number(s.slice(12, 14));
  if (!/^(?:19|20)/.test(s.slice(6)) || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  return "10X98765432"[weights.reduce((n, w, i) => n + w * Number(s[i]), 0) % 11] === s[17].toUpperCase();
};
const cardNumber = (s: string) => {
  const digits = [...s].reverse().map(Number);
  return digits.reduce((n, d, i) => n + (i % 2 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d), 0) % 10 === 0 && new Set(digits).size > 1;
};

/** Paragraphs are parted by empty lines; an excepted one is not looked at. */
function* paragraphs(text: string): Generator<{ at: number; text: string }> {
  let at = 0;
  for (const gap of text.matchAll(/\n[ \t]*\n/g)) {
    yield { at, text: text.slice(at, gap.index) };
    at = gap.index + gap[0].length;
  }
  yield { at, text: text.slice(at) };
}

export function findSecrets(text: string, except: Config["materials"]["secrets"]["except"]): Secret[] {
  const out: Secret[] = [];
  const add = (start: number, end: number, label: string, tag: Secret["tag"]) => { if (!out.some((s) => start < s.end && end > s.start)) out.push({ start, end, label, tag }); };
  const kept = (p: string) => except.words.some((w) => p.includes(w)) || except.domains.some((d) => p.toLowerCase().includes(d.toLowerCase()));
  for (const p of paragraphs(text)) {
    if (kept(p.text)) continue;
    for (const [pattern, label] of PATTERNS) for (const m of p.text.matchAll(pattern)) {
      const start = p.at + m.index + (m[1] ? m[0].lastIndexOf(m[1]) : 0);
      add(start, start + (m[1] ?? m[0]).length, label, SECRET_TAGS.secret);
    }
    for (const m of p.text.matchAll(/(?<![\w.-])\d{17}[\dXx](?![\w-])/g)) if (idNumber(m[0])) add(p.at + m.index, p.at + m.index + 18, "证件号", SECRET_TAGS.id);
    for (const m of p.text.matchAll(/(?<![\w.-])(?:\d{16,19}|\d{4}(?: \d{4}){3}(?: \d{1,3})?)(?![\w-])/g)) {
      const digits = m[0].replaceAll(" ", "");
      if (/^[3-6]/.test(digits) && cardNumber(digits)) add(p.at + m.index, p.at + m.index + m[0].length, "银行卡号", SECRET_TAGS.card);
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** What is done with them for material of this kind and origin going into this space. */
export function secretHandling(config: Config, at: { spaceId: string; from: string; kind: MaterialKind }): Pick<SecretRule, "do" | "before"> {
  return config.materials.secrets.rules.find((r) => (!r.spaces.length || r.spaces.includes(at.spaceId)) && (!r.from.length || r.from.includes(at.from)) && (!r.kinds.length || r.kinds.includes(at.kind)))
    ?? { do: "none", before: false };
}
