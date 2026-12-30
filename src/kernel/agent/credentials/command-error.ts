// Decode the *protocol's* error fields, not business data. A log query may successfully return
// a thousand real 403s. Neither that data nor a URL printed elsewhere is evidence about this call.
import { stripVTControlCharacters } from "node:util";
import { COMMAND_OUTPUT_LIMIT } from "../../../core/util.ts";
import { applicationUrl } from "./credential-access.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const parse = (s: string): unknown => { try { return JSON.parse(s); } catch { return undefined; } };
export type CommandError = { reason: "failed" | "denied"; applyUrl: string | null; definitive: boolean; limited?: boolean; authentication?: boolean; network?: boolean; local?: boolean; dependency?: boolean };
const failed = (definitive = false): CommandError => ({ reason: "failed", applyUrl: null, definitive });

// Read complete, top-level JSON frames between the CLI's progress lines; never promote a
// nested log row to the result. A trailing malformed/truncated frame invalidates the previous one.
export function outputFrame(raw: string, observe?: (frame: Obj) => void): Obj | undefined {
  if (!raw || raw.length > COMMAND_OUTPUT_LIMIT) return;
  const direct = parse(raw);
  if (direct !== undefined) {
    if (!obj(direct)) return;
    observe?.(direct);
    return direct;
  }
  let last: Obj | undefined, begin = -1, atLine = true, depth = 0, string = false, escape = false, frames = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (begin < 0) {
      if (atLine && (c === " " || c === "\t" || c === "\r")) continue;
      // A leading fragment may be a single row from the tail of a larger result.
      if (atLine && (c === "}" || c === "]")) return;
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
          if (obj(v)) { last = v; observe?.(v); }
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
export const commandDocumentation = (s: string) => /^[ \t]*(?:#{1,6}[ \t]|~~~|```|usage:\s|用法[：:]|(?:examples?|(?:sample|example) (?:response|output)|(?:response|output) example|例如|(?:返回|用法|输出|响应|使用)?示例)[：:][ \t]*$)/im.test(s);
export const resultFrame = (output: string, exit: number) =>
  exit === 0 && !settled(output) || commandDocumentation(output) ? undefined : outputFrame(output);
export const settled = (output: string) => /[}\]]\s*(?:\n\[omem\] [^\n]*\s*)*$/.test(output);

const msgKeys = ["message", "Message", "msg", "errmsg", "err_msg", "error_msg", "errorMessage", "error_message"];
const codeKeys = ["code", "Code", "error_code", "errorCode", "type", "errorType"];
const denialCode = /^(?:Access[_-]?Forbidden|Access[_-]?Denied(?:Exception)?|Permission[_-]?Denied|No[_-]?Permission|Forbidden|Insufficient[_-]?Permissions?)$/i;
const authCode = /^(?:AUTH_REQUIRED|UNAUTHENTICATED|Unauthori[sz]ed|AUTH_EXPIRED|Invalid[_-]?Token|Expired[_-]?Token|Token[_-]?Expired)$/i;
const deniedText = /\b(?:permission[ _-]?denied|access[ _-]?denied|forbidden|no[ _-]permission|not[ _-]authori[sz]ed|insufficient[ _-]permissions?)\b|没有权限|无权限|权限不足|无访问权限|没有访问权限/i;
// Keep the legacy nonzero-exit, error-message contract separate from newer signals.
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
// Diagnose a missing dependency only from a process diagnostic or the protocol's own error fields.
const missingDependency = /\b(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ModuleNotFoundError|[A-Z0-9_]+_INSTALL_PATH_ERROR|cannot find (?:module|package)|no module named|executable file not found in \$PATH|not found in (?:the )?\$?PATH|command not found|spawn \S+ ENOENT)\b/i;
const localFailure = /\b(?:EACCES|EPERM|EROFS|read-only file system|operation not permitted)\b|\[Errno (?:1|13|30)\]|(?:^|\s)(?:open|mkdir|stat|exec|unlink|write|chmod|chown|scandir)\s+['"]?(?:\.?\.?\/|[a-z]:\\)|(?:^|\s)(?:\.?\.?\/|[a-z]:\\)\S+:\s*permission denied|permission denied\s*[:(]\s*['"]?publickey|只读文件系统/i;
// A service can name a resource as a path. A path alone is weaker evidence than a
// transport status or an explicit denial code, unlike an errno or a failed syscall.
const pathHint = /(?:(?:^|\s)read\s+|permission denied\s*[:(]\s*)['"]?(\.?\.?\/|[a-z]:\\)/i;
function localPath(message: string, service: boolean) {
  const path = pathHint.exec(message)?.[1];
  return !!path && !(service && path === "/");
}
const authText = /\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+401|auth(?:entication)?[ _-]required|unauthori[sz]ed|unauthenticated|not (?:authenticated|logged in)|(?:jwt|token|session|credentials?|login) (?:has |is )?expired|invalid (?:access )?token)\b|(?:登录|令牌|凭证|会话).{0,8}(?:过期|失效)|未登录|尚未登录/i;
const limitedText = /\b(?:rate[ _-]?limit(?:ed|[ _-]exceeded)|too many requests)\b|请求过于频繁|触发限流|已被限流/i;
// A second login may succeed moments later on the same connection. That is not evidence of a denial.
const networkCode = /\b(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT)\b/i;
const networkText = /\b(?:(?:connect(?:ion)?|request|network|gateway|i\/o|read) timed? ?out|connection (?:refused|reset by peer)|socket hang up|could not resolve host|temporary failure in name resolution|network is unreachable|bad gateway)\b|(?:连接|网络|请求)超时|域名解析失败|网络不可达/i;
const serviceUnavailable = /(?:\b(?:backend|server|service|upstream) (?:is )?(?:temporarily )?unavailable|服务暂不可用)\s*[.!。！]?$/i;
const connectionFailure = (text: string) => networkCode.test(text) || networkText.test(text) || serviceUnavailable.test(text);
const remoteDenial = /\b(?:not authori[sz]ed to (?:perform|access)|access forbidden|insufficient privileges?)\b|缺少(?:调用|读取|访问)权限|无权(?:访问|读取|调用)|没有(?:读取|调用)权限/i;
const httpStatus = /\bHTTP(?:\/\d(?:\.\d)?)?(?:\s+(?:error|status)(?:\s+code)?)?\s*[:=]?\s*([45]\d\d)\b/i;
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
  if (n >= 500 || n === 408) return { ...failed(true), network: true };
  return n === 403 ? {reason:"denied", applyUrl:null, definitive:true} : {...failed(true), ...(n === 429 && {limited:true})};
}
// A known transport wrapper may quote the *server error object* inside its message. Never
// parse arbitrary JSON described by message prose, and never recurse into an RPC's Result / data.
const wrapped = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+(?:error|status))?|(?:API\s+)?returned\s+(?:error\s+)?status)\s+([45]\d\d)(?:[ \t]+(?:Bad Request|Forbidden))?\s*:\s*(\{[\s\S]*\})\s*$/i;
function wrappedError(status: number, payload: string, depth: number): CommandError {
  if (depth < 2 && (status === 400 || status === 403)) {
    const nested = parse(payload);
    const inner = obj(nested) ? envelope(nested, depth + 1, true) : undefined;
    if (inner?.definitive) return inner;
  }
  return statusOf(status);
}
function errorFields(e: Obj, depth: number, refused = false): CommandError {
  const codes = codeKeys.map(k => e[k]).filter((v): v is string => typeof v === "string" && v.length <= 80);
  const texts = msgKeys.map(k => e[k]).filter((v): v is string => typeof v === "string" && v.length <= 12000)
    .map(s => s.replace(/\[omem\][^\n]*/g, "").trim());
  const status = ["httpStatus","http_status","statusCode","status_code","status","code"].map(k=>statusNumber(e[k])).find(v=>v!==undefined);
  if ([...codes, ...texts].some(t => missingDependency.test(t))) return { ...failed(true), dependency: true, local: true };
  if (codes.some(c => authCode.test(c))) return authentication();
  // A local OS failure is not the service refusing access to a resource.
  const denied = codes.some(c => denialCode.test(c)) || status === 403;
  if (codes.some(c => /^(?:EACCES|EPERM|EROFS)$/i.test(c)) || texts.some(t => localFailure.test(t))) return { ...failed(true), local: true };
  if (texts.some(t => localPath(t, refused || denied || typed.test(t) || httpStatus.test(t) || wrapped.test(t)))) return failed(true);
  if (status !== undefined && status !== 400 && status !== 403) return statusOf(status);
  if (codes.some(c => limitedText.test(c)) || texts.some(t => limitedText.test(t))) return statusOf(429);
  if (texts.some(t => authText.test(t))) return authentication();
  if (codes.some(c => networkCode.test(c)) || texts.some(connectionFailure)) return { ...failed(true), network: true };
  // An HTTP 400/403 wrapper may contain a more specific failure or an application link.
  for (const m of texts) {
    const w = wrapped.exec(m);
    if (!w) continue;
    const detail = wrappedError(Number(w[1]), w[2]!, depth);
    if (!denied || detail.reason === "failed" || detail.applyUrl) return detail;
  }
  const http = texts.map(m => httpStatus.exec(m)?.[1]).find(Boolean);
  if (http && http !== "400" && http !== "403") return statusOf(Number(http));
  if (denied || http === "403") return {reason:"denied", applyUrl:link(e,texts), definitive:true};
  if (http) return statusOf(Number(http));
  if (texts.some(m => typed.test(m) || deniedText.test(m) || remoteDenial.test(m))) return {reason:"denied",applyUrl:link(e,texts),definitive:true};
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
        if (v === undefined && !/^\s*[\[{]/.test(item.text) && !commandDocumentation(item.text))
          return errorFields({message:item.text}, depth);
      }
    }
    return failed();
  }
  if (obj(o.ResponseMetadata) && obj(o.ResponseMetadata.Error)) return errorFields(o.ResponseMetadata.Error, depth);
  const e = o.error ?? o.err;
  const flagged = e != null || o.ok === false || o.success === false || failureStatus(o.status) || o.type === "error";
  const transport = ["httpStatus","http_status","statusCode","status_code","status"].map(k=>statusNumber(o[k])).find(v=>v!==undefined);
  if (!flagged && !inner && transport === undefined) return;
  const root = errorFields(o,depth);
  if (transport !== undefined && transport !== 400 && transport !== 403) return statusOf(transport);
  if (root.authentication || root.limited || root.network || root.local) return root;
  if (obj(e) || typeof e === "string") {
    const explicit = errorFields(obj(e) ? e : {message:e}, depth, transport === 403);
    if (explicit.definitive) return explicit;
  }
  return root;
}

// A plain CLI refusal must be the final diagnostic, never a match somewhere in query rows,
// an example or another wrapper's explanation. An unqualified OS "Permission denied" is ambiguous.
const header = /^(?:[✗✘×❌]\s*)?(?:[\w.-]+\s+){0,4}(?:api|rpc|http|server)\s+error\s*[:：]/i;
const progressLine = /^(?:\[info\][ \t]|[^:{}]{1,120}(?:\.\.\.|…)$)/i;
function terminalError(output: string, afterFrame = false) {
  if (output.length > COMMAND_OUTPUT_LIMIT || commandDocumentation(output)) return;
  const lines = stripVTControlCharacters(output).split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("[omem]"));
  if (!lines.length || (afterFrame ? lines.length < 2 : lines.some(l => /^(?:\{|\[\s*[{["\]])/.test(l)))) return;
  // A final machine-readable reason can veto a retry even when a generic refusal came first.
  if (!afterFrame && lines.some(l => /^(?:Error: |ModuleNotFoundError: |code: )/.test(l) && missingDependency.test(l))) return { ...failed(true), dependency: true, local: true };
  const reason = /^reason[ _-]?code\s*[:=]\s*(?:[\w.-]{1,64}\/){0,4}([\w.-]{1,64})$/i.exec(lines.at(-1)!)?.[1];
  if (reason && authCode.test(reason)) return authentication();
  if (reason && limitedText.test(reason)) return statusOf(429);
  // Instructions after an API error are not evidence of denial. Only an explicit final fault can veto it.
  // A short service diagnostic can have progress indicators before it. Do not
  // search arbitrary output or rows for a matching header.
  const start = !afterFrame && lines.length <= 6
    ? lines.findIndex(line => header.test(line) || !progressLine.test(line)) : -1;
  const first = start >= 0 && header.test(lines[start]!);
  if (first && lines.length > start + 1) {
    const tail = terminalLine(lines.at(-1)!, true);
    if (tail?.definitive && tail.reason === "failed") return tail;
  }
  return terminalLine(first ? lines[start]! : lines.at(-1)!, afterFrame);
}
function terminalLine(line: string, explicitOnly: boolean) {
  if (line.length > 2000) return;
  const msg = line.replace(/^(?:\[[^\]\r\n]{1,64}\]\s*(?=(?:error|fatal)\s*[:：]))?(?:[✗✘×❌]\s*)?/i, "");
  const marked = /^(?:(?:[\w.-]+\s+){0,4}(?:api|rpc|http|request|server)\s+)?(?:error|failed|fatal|错误|失败)\s*[:：]\s*/i;
  const body = msg.replace(marked, "");
  const http = /^(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+(?:error|status)(?:\s+code)?)?[\s:=]+|(?:API\s+)?returned\s+(?:error\s+)?status\s+|(?:status(?:_code)?|code)\s*[:=]\s*|(?=40[13]\s+(?:unauthorized|forbidden)))([45]\d\d)\b/i.exec(body);
  if (missingDependency.test(msg)) return { ...failed(true), dependency: true, local: true };
  if (explicitOnly && !http && !marked.test(msg) && !/^(?:EACCES|EPERM|EROFS)\b/i.test(msg)) return;
  // A service may use 403 for throttling or a stale token. Honor the specific
  // diagnostic before triggering a resource check on a different login.
  if (http) {
    const status = Number(http[1]);
    if (status !== 400 && status !== 403) return statusOf(status);
    const payload = /^\s*(?:(?:Bad Request|Forbidden)\s*)?:\s*(\{.*\})$/i.exec(body.slice(http[0].length));
    if (payload) return wrappedError(status, payload[1]!, 0);
    if (status === 400) return statusOf(status);
  }
  if (localFailure.test(msg) || localPath(msg, !!http)) return failed(true);
  if (connectionFailure(msg)) return { ...failed(true), network: true };
  if (limitedText.test(body)) return statusOf(429);
  if (http) return authText.test(body) ? authentication() : statusOf(403);
  if (header.test(line)) {
    if (typed.test(body)) return errorFields({message: body}, 0);
    if (/^(?:read|view|list|get)[ _-]permission[ _-]denied[.!]?$/i.test(body)) return statusOf(403);
  }
  if (/^(?:unauthori[sz]ed|unauthenticated|not authenticated|未登录|登录已过期)/i.test(body) ||
      marked.test(msg) && (authText.test(body) || /\berrno\s*[:=]\s*401\b/i.test(body))) return authentication();
  if (/^(?:permission denied|access denied|forbidden|no permission|(?:you are )?not authori[sz]ed|insufficient permissions?)\b|^(?:没有权限|无权限|权限不足|无访问权限|没有访问权限|无权访问)/i.test(body)) {
    if (authText.test(body)) return authentication();
    if (/^permission denied\b/i.test(body) && !/\b(?:api|rpc|http|server)\b/i.test(msg)) return failed();
    return { reason:"denied" as const, applyUrl:link({}, [body]), definitive:true };
  }
}

const explicitFailure = (frame: Obj) => frame.isError === true || frame.ok === false || frame.success === false ||
  obj(frame.ResponseMetadata) && obj(frame.ResponseMetadata.Error) ||
  frame.jsonrpc === "2.0" && obj(frame.error) && Number.isInteger(frame.error.code);
const failedStatus = (frame: Obj) => failureStatus(frame.status) && (frame.error != null || frame.err != null);
const explicitSuccess = (frame?: Obj) => frame?.ok === true || frame?.success === true || frame?.isError === false;

/** A status and an error can describe a returned job. Trust this weaker envelope
 * only as a single response, optionally surrounded by progress and host notes. */
export function ambiguousStatus(output: string, frame: Obj) {
  if (!failedStatus(frame) || explicitFailure(frame)) return false;
  if (explicitSuccess(frame)) return true;
  const body = output.trim().replace(/(?:\n\[omem\] [^\n]*)+$/, "").trim();
  const start = body.indexOf("{");
  if (start < 0 || body.slice(0, start).split("\n").some(line => line.trim() && !progressLine.test(line.trim()))) return true;
  return !obj(parse(body.slice(start)));
}

export function commandError(output: string, exit: number, frame = resultFrame(output, exit)): CommandError | undefined {
  if (exit === 127 && /(?:^|:\s)[\w.+-]+: not found\s*$/im.test(output)) return { ...failed(true), dependency: true, local: true };
  if (exit === 126 && /^\[omem\] /m.test(output)) return failed(true);
  if (frame) {
    // Without a failing process, require an explicit protocol failure; a row can have an error, code or status column.
    // A bare `status: "failed"` is how a job or task row says it failed, not how the call did: only with an error beside it.
    if (exit === 0 && !explicitFailure(frame) && (!failedStatus(frame) || ambiguousStatus(output, frame))) return;
    const signal = envelope(frame,0);
    // A terminal diagnostic can veto a retry, never establish a denial by itself.
    // A CLI may print the same refusal as JSON on stdout and a summary on stderr.
    const tail = exit !== 0 && output.includes("\n") ? terminalError(output, true) : undefined;
    if (tail?.definitive && !(signal?.reason === "denied" && tail.reason === "denied")) return failed(true);
    if (signal || exit === 0 || frame.ok === true || frame.success === true || frame.isError === false) return signal;
    const n = statusNumber(frame.status);
    if (n !== undefined) return statusOf(n);
    // Some transports return just a single diagnostic field with a failing exit.
    if (Object.keys(frame).length === 1 && typeof frame.message === "string" &&
        /^(?:you are not authori[sz]ed to (?:perform|access)|HTTP(?:\/\d(?:\.\d)?)?\s+[45]\d\d\b)/i.test(frame.message))
      return errorFields(frame, 0);
  }
  if (exit !== 0) return terminalError(output);
}

/** Read at most the diagnostic tail, not an entire base64-encoded capture. A UTF-16
 * code unit needs at most three UTF-8 bytes (four base64 characters). */
export function commandStreamTail(encoded: string) {
  return Buffer.from(encoded.slice(-4 * (COMMAND_OUTPUT_LIMIT + 1)), "base64").toString().slice(-COMMAND_OUTPUT_LIMIT);
}

/** Either stream can veto a retry. The two streams can also independently confirm
 * the same refusal when a missing newline made the combined result unreadable. */
export function executionError(call: { output: string; code: number; stdout?: string; stderr?: string }, frame?: Obj) {
  const combined = commandError(call.output, call.code, frame);
  if (!call.stderr || combined?.definitive && combined.reason === "failed") return combined;
  if (!call.code && !combined && (!call.output.includes("{") || commandDocumentation(call.output))) return combined;
  const stderr = commandStreamTail(call.stderr);
  if (stderr === call.output) return combined;
  const stdout = call.stdout && commandStreamTail(call.stdout);
  // A zero exit needs a complete pair and an explicit failure envelope on
  // one stream. The other can veto a refusal, never create one.
  if (!call.code) {
    if (!stdout || call.output.length >= COMMAND_OUTPUT_LIMIT ||
      call.output !== stdout + stderr && call.output !== stderr + stdout) return combined;
    const out = resultFrame(stdout, 0), err = resultFrame(stderr, 0);
    // The order in which the two pipes drain must never choose the login.
    if (explicitSuccess(out) && err && commandError(stderr, 0, err) ||
        explicitSuccess(err) && out && commandError(stdout, 0, out)) return failed(true);
    if (!combined && (settled(call.output) || ![stdout, stderr].some(s => commandError(s, 0)?.reason === "denied"))) return combined;
  }
  const diagnostic = commandError(stderr, call.code || 1);
  if (diagnostic?.definitive && diagnostic.reason === "failed") return diagnostic;
  const primary = stdout ? commandError(stdout, call.code || 1) : undefined;
  if (primary?.definitive && primary.reason === "failed") return primary;
  if (!call.code || diagnostic?.reason !== "denied") return combined;
  if (stdout && call.output.length < COMMAND_OUTPUT_LIMIT) {
    const errorFirst = call.output === stderr + stdout;
    // Never synthesize a refusal from a truncated, interleaved or unrelated pair.
    if (primary?.reason === "denied" && (errorFirst || call.output === stdout + stderr))
      return combined?.applyUrl ? combined : primary;
    // A leading diagnostic joined directly to a result is not a terminal error.
    if (errorFirst && !stderr.endsWith("\n")) return failed(true);
  }
  return combined?.reason === "denied" ? combined : failed(true);
}
