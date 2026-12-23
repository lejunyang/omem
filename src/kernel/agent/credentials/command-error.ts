// Decode the *protocol's* error fields, not business data. A log query may successfully return
// a thousand real 403s. Neither that data nor a URL printed elsewhere is evidence about this call.
import { COMMAND_OUTPUT_LIMIT } from "../../../core/util.ts";
import { applicationUrl } from "./credential-access.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };
export type CommandError = { reason: "failed" | "denied"; applyUrl: string | null; definitive: boolean; limited?: boolean; authentication?: boolean };
const failed = (definitive = false): CommandError => ({ reason: "failed", applyUrl: null, definitive });

// Read complete, top-level JSON frames between the CLI's progress lines; never promote a
// nested log row to the result. A trailing malformed/truncated frame invalidates the previous one.
export function outputFrame(raw: string): Obj | undefined {
  if (!raw || raw.length > COMMAND_OUTPUT_LIMIT) return;
  const direct = parse(raw);
  if (direct !== undefined) return obj(direct) ? direct : undefined;
  let last: Obj | undefined, begin = -1, atLine = true, depth = 0, string = false, escape = false, frames = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (begin < 0) {
      if (atLine && (c === "{" || (c === "[" && /^\s*(?:[{}\[\]"-]|\d|true\b|false\b|null\b)/.test(raw.slice(i + 1, i + 40))))) {
        if (++frames > 32) return;
        begin = i; last = undefined;
      } else { atLine = c === "\n"; continue; }
    }
    if (string) {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === '"') string = false;
    } else if (c === '"') string = true;
    else if (c === "{" || c === "[") { if (++depth > 64) return; }
    else if (c === "}" || c === "]") {
      if (--depth < 0) return;
      if (!depth) {
        const end = i + 1;
        while (i + 1 < raw.length && /[ \t\r]/.test(raw[i + 1]!)) i++;
        if (i + 1 === raw.length || raw[i + 1] === "\n") {
          const v = parse(raw.slice(begin, end));
          if (obj(v)) last = v;
        }
        begin = -1; atLine = false;
      }
    }
  }
  return begin < 0 ? last : undefined;
}

/**
 * The frame that is this call's result. A command that exited 0 and printed more after the JSON printed a document
 * (help, a guide with examples): what the example says is not what happened.
 */
export const resultFrame = (output: string, exit: number) => exit === 0 && !settled(output) ? undefined : outputFrame(output);
export const settled = (output: string) => /[}\]]\s*(?:\n\[omem\] [^\n]*\s*)*$/.test(output);

const msgKeys = ["message", "Message", "msg", "errmsg", "err_msg", "error_msg", "errorMessage", "error_message"];
const codeKeys = ["code", "Code", "error_code", "errorCode", "type", "errorType"];
const denialCode = /^(?:AccessForbidden|AccessDenied(?:Exception)?|PermissionDenied|NoPermission|Forbidden|InsufficientPermissions?)$/i;
const authCode = /^(?:AUTH_REQUIRED|UNAUTHENTICATED|Unauthorized|AUTH_EXPIRED|InvalidToken|ExpiredToken)$/i;
const deniedText = /\b(?:permission[ _-]?denied|access[ _-]?denied|forbidden|no[ _-]permission|not[ _-]authori[sz]ed|insufficient[ _-]permissions?)\b|没有权限|无权限|权限不足|无访问权限|没有访问权限/i;
// Preserve the legacy nonzero-exit, error-message contract. New protocol evidence is
// diagnostic; it is not by itself authority to retry with another account's credentials.
export function priorMessageDenial(o: Obj | undefined, exit: number) {
  if (!exit || !o) return false;
  const error = o.error ?? o.err;
  const messages: unknown[] = typeof error === "string" ? [error] : [];
  const keys = msgKeys.filter(k => k !== "Message");
  if (obj(error)) for (const k of keys) messages.push(error[k]);
  if (error != null || o.success === false || o.ok === false || failureStatus(o.status))
    for (const k of keys) messages.push(o[k]);
  return messages.some(m => typeof m === "string" && m.length <= 2000 && deniedText.test(m));
}
const typed = /(?:^|[,;\s])(?:type|code)\s*[:=]\s*(AccessForbidden|NoPermission|PermissionDenied|AccessDenied)\b/i;
const applyText = /(?:apply\s+for\s+(?:permission|access)|(?:permission|access)\s+application\s+(?:url|link)|权限申请(?:链接|地址)?|申请权限(?:链接|地址)?)[ \t]*[:：][ \t]*(https?:\/\/[^\s<>"'()（）\[\]，。；]+)/i;
function safeLink(value: unknown) {
  if (typeof value !== "string" || !/^https?:\/\//i.test(value) || /[\s\\<>"'`\p{Cc}\p{Cf}]|%(?:00|0a|0d)/iu.test(value)) return null;
  return applicationUrl(value);
}
function link(o: Obj, messages: string[]) {
  for (const k of ["applyUrl","apply_url","permissionUrl","permission_url"]) {
    const url = safeLink(o[k]); if (url) return url;
  }
  for (const m of messages) {
    const url = safeLink(applyText.exec(m)?.[1]); if (url) return url;
  }
  return null;
}
const statusNumber = (v: unknown) => (typeof v === "number" || typeof v === "string") && /^[45]\d\d$/.test(String(v)) ? Number(v) : undefined;
const authentication = (): CommandError => ({ ...failed(true), authentication: true });
const failureStatus = (v: unknown) => typeof v === "string" && /^(?:error|fail(?:ed|ure)?)$/i.test(v);
function statusOf(n: number): CommandError {
  if (n === 401) return authentication();
  return n === 403 ? {reason:"denied", applyUrl:null, definitive:true} : {...failed(true), ...(n === 429 && {limited:true})};
}
// A known transport wrapper may quote the *server error object* inside its message. Never
// parse arbitrary JSON described by message prose, and never recurse into an RPC's Result / data.
const wrapped = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+(?:error|status))?|(?:API\s+)?returned\s+(?:error\s+)?status)\s+([45]\d\d)\s*:\s*(\{[\s\S]*\})\s*$/i;
function errorFields(e: Obj, depth: number): CommandError {
  const codes = codeKeys.map(k => e[k]).filter((v): v is string => typeof v === "string" && v.length <= 80);
  const texts = msgKeys.map(k => e[k]).filter((v): v is string => typeof v === "string" && v.length <= 12000);
  const status = ["httpStatus","http_status","statusCode","status_code","status","code"].map(k=>statusNumber(e[k])).find(v=>v!==undefined);
  if (codes.some(c => authCode.test(c))) return authentication();
  // A local OS failure is not the service refusing access to a resource.
  if (codes.some(c => /^(?:EACCES|EPERM|EROFS)$/i.test(c)) || texts.some(t => /^(?:EACCES|EPERM|EROFS)\s*:/i.test(t))) return failed(true);
  if (status !== undefined && status !== 400 && status !== 403) return statusOf(status);
  // Explicit access errors can be carried by an HTTP 400 wrapper.
  if (codes.some(c => denialCode.test(c)) || status === 403) return {reason:"denied", applyUrl:link(e,texts), definitive:true};
  for (const m of texts) {
    const w = wrapped.exec(m);
    if (w) {
      const n = Number(w[1]), nested = depth < 2 && parse(w[2]!);
      if (n !== 400 && n !== 403) return statusOf(n);
      if (obj(nested)) {
        const inner = envelope(nested, depth + 1, true);
        if (inner?.definitive) return inner;
      }
      return statusOf(n);
    }
  }
  for (const m of texts) {
    const n = /^HTTP(?:\/\d(?:\.\d)?)?\s+([45]\d\d)\b/i.exec(m.trim());
    if (n) return Number(n[1]) === 403 ? {reason:"denied", applyUrl:link(e,texts), definitive:true} : statusOf(Number(n[1]));
  }
  if (texts.some(m => /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+401|AUTH_REQUIRED|token (?:has )?expired)\b|\bnot authenticated\b/i.test(m))) return authentication();
  if (texts.some(m => typed.test(m) || deniedText.test(m))) return {reason:"denied",applyUrl:link(e,texts),definitive:true};
  return status === undefined ? failed() : statusOf(status);
}
function envelope(o: Obj, depth: number, inner = false): CommandError | undefined {
  if (o.success === true || o.ok === true || (typeof o.status === "string" && /^(?:success|ok)$/i.test(o.status)) || o.isError === false) return;
  if (o.isError === true) {
    if (depth < 2 && Array.isArray(o.content) && o.content.length === 1) {
      const item = o.content[0];
      if (obj(item) && item.type === "text" && typeof item.text === "string" && item.text.length <= 12000) {
        const v = parse(item.text);
        if (obj(v)) return envelope(v,depth+1,true) ?? failed();
      }
    }
    return failed();
  }
  if (obj(o.ResponseMetadata) && obj(o.ResponseMetadata.Error)) return errorFields(o.ResponseMetadata.Error, depth);
  const e = o.error ?? o.err;
  const flagged = e != null || o.ok === false || o.success === false || failureStatus(o.status);
  const transport = ["httpStatus","http_status","statusCode","status_code"].map(k=>statusNumber(o[k])).find(v=>v!==undefined);
  if (!flagged && !inner && transport === undefined) return;
  const root = errorFields(o,depth);
  if (transport !== undefined && transport !== 400 && transport !== 403) return statusOf(transport);
  if (obj(e) || typeof e === "string") {
    const explicit = errorFields(obj(e) ? e : {message:e}, depth);
    if (explicit.definitive) return explicit;
  }
  return root;
}
export function commandError(output: string, exit: number, frame = resultFrame(output, exit)): CommandError | undefined {
  if (exit === 126 && /^\[omem\] /m.test(output)) return failed(true);
  if (frame) {
    // Without a failing process, require an explicit protocol failure; a row can have an error, code or status column.
    // A bare `status: "failed"` is how a job or task row says it failed, not how the call did: only with an error beside it.
    if (exit === 0 && !(frame.isError === true || frame.ok === false || frame.success === false ||
      failureStatus(frame.status) && (frame.error != null || frame.err != null) || obj(frame.ResponseMetadata) && obj(frame.ResponseMetadata.Error) ||
      frame.jsonrpc === "2.0" && obj(frame.error) && Number.isInteger(frame.error.code))) return;
    const signal = envelope(frame,0);
    if (signal || exit === 0 || frame.ok === true || frame.success === true || frame.isError === false) return signal;
    const n = statusNumber(frame.status);
    return n === undefined ? undefined : statusOf(n);
  }
  if (exit !== 0 && output.length < 1000) {
    const plain = /^HTTP(?:\/\d(?:\.\d)?)?\s+([45]\d\d)(?: [\w -]+)?[.!]?$/i.exec(output.trim());
    if (plain) return statusOf(Number(plain[1]));
  }
}
