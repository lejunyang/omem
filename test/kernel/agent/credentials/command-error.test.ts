import { expect, it } from "vitest";
import { commandError, executionError, outputFrame, commandStreamTail } from "../../../../src/kernel/agent/credentials/command-error.ts";

const link = "https://access.example.test/apply?target=table&op=read";
const mcp = (payload: unknown, isError=true) => JSON.stringify({content:[{type:"text",text:JSON.stringify(payload)}],isError},null,2);
const rds = (url:string) => JSON.stringify({status:"error", data:null, error:{code:"API_ERROR", message:
  "API returned error status 400: " + JSON.stringify({ResponseMetadata:{Error:{Code:"NoPermission",Message:"ListTables no permission, please go to apply for permission："+url}},Result:null}).replaceAll("&","\\u0026")}});
it("reads the SQL and MCP transport's actual nested error, including multiline CLI progress and rc=0", () => {
  expect(commandError(rds(link)+"\n[omem] 已提示\n",1)).toMatchObject({reason:"denied",applyUrl:link});
  const wrapped = mcp({code:-32603,message:"query: code=101403 message=code: 101403, type: AccessForbidden, msg: no example.read permission of a"});
  for (const code of [0,1]) expect(commandError("=== call A\nCalling tool...\n"+wrapped+"\n[omem] note\n=== call B\n"+wrapped,code))
    .toMatchObject({reason:"denied",applyUrl:null});
  expect(commandError('{"success":false,"error":{"statusCode":403,"apply_url":"'+link+'"}}',0)).toMatchObject({reason:"denied",applyUrl:link});
  expect(commandError("HTTP/1.1 403 Forbidden",1)?.reason).toBe("denied");
});
it("status codes are evidence only in a failure, auth and generic errors never become an access grant", () => {
  for (const n of [400,401,404,429,500,503]) {
    expect(commandError(JSON.stringify({ok:false,error:{status_code:n,message:"operation failed"}}),0)?.reason).toBe("failed");
    expect(commandError(JSON.stringify({ok:false,error:{message:"HTTP "+n+" response mentions permission denied"}}),1)?.reason).toBe("failed");
  }
  expect(commandError('{"isError":true,"content":[{"type":"text","text":"403"}]}',0)?.reason).toBe("failed");
  expect(commandError(mcp({code:-32603,message:"query returned 101403 rows; see "+link}),0)).toMatchObject({reason:"failed",applyUrl:null});
  expect(commandError('{"status":"error","error":{"code":"AUTH_REQUIRED","message":"Not authenticated"}}',1)).toMatchObject({reason:"failed",definitive:true});
  expect(commandError('[omem] 这条命令没有启动：omem 未能准备所选账号的命令隔离环境。',126)).toMatchObject({reason:"failed",definitive:true});
  expect(commandError(JSON.stringify({status:{toString:"bad"},data:{error:"permission denied"}}),0)).toBeUndefined();
  expect(commandError('{"ok":false,"error":{"code":"EACCES","message":"permission denied"}}',1)?.reason).toBe("failed");
  expect(commandError("HTTP 429 Too Many Requests",1)).toMatchObject({reason:"failed",limited:true});
});
it("does not search success results, nested data/arrays, untrusted URL fields or arbitrary text", () => {
  const row={httpStatus:403,message:"permission denied; apply for permission: "+link};
  for(const o of [{status:"success",data:row}, {ok:true,error:row}, {data:row}, {logs:[row]}, {error:row}, [row], {isError:false, content:[row]}])
    expect(commandError(JSON.stringify(o,null,2),0)).toBeUndefined();
  expect(commandError('{"status":"error","data":{"httpStatus":403},"error":{"message":"query failed"}}',1)?.reason).toBe("failed");
  expect(commandError("select 403\nlog: permission denied "+link,1)).toBeUndefined();
  expect(commandError('{"ok":false,"error":{"code":"NoPermission","url":"'+link+'","message":"Documentation: '+link+'"}}',1)?.applyUrl).toBeNull();
  for (const bad of ["javascript:alert(1)","//attacker.invalid/x","https://user:password@example.test/x","https://example.test/ok%0aInjected","https://example.test\\@other.test/x"])
    expect(commandError(rds(bad),1)?.applyUrl).toBeNull();
  expect(outputFrame(mcp({code:"NoPermission"})+"\n{\n")).toBeUndefined();
  expect(commandError("a".repeat(21000)+mcp({code:"NoPermission"}),1)).toBeUndefined();
});
it("a successful command's own rows saying a job failed are data, not the call failing", () => {
  expect(commandError(JSON.stringify({id:"job-1",status:"failed",name:"nightly"}),0)).toBeUndefined();
  expect(commandError('{"ts":1,"status":"ok"}\n{"ts":2,"status":"error","message":"permission denied for table x"}',0)).toBeUndefined();
  expect(commandError('{"status":"error","error":{"message":"permission denied"}}',0)).toMatchObject({reason:"denied"});
  const entry = '{"status":"failed","error":"Access denied"}';
  expect(commandError("Job history:\n  " + entry, 0)).toBeUndefined();
  expect(commandError('{"status":"done"}\n' + entry, 0)).toBeUndefined();
  expect(commandError('{"ok":true,"status":"failed","error":"Access denied"}', 0)).toBeUndefined();
  expect(commandError("Loading…\n  " + entry + "\n[omem] note", 0)?.reason).toBe("denied");
  expect(commandError("Job history:\n  " + entry, 1)?.reason).toBe("denied");
});

it("进度之后允许缩进的顶层结果，不能从数组、局部片段或示例里捞出一行", () => {
  const denial = '{"ok":false,"error":{"code":"PERMISSION_DENIED"}}';
  const report = "Loading...\n  " + denial;
  for (const output of [report, "Loading...\n\t" + JSON.stringify(JSON.parse(denial), null, 2)])
    expect(commandError(output, 0), output).toMatchObject({ reason: "denied" });
  for (const output of ["Loading...\n  [\n    " + denial + "\n  ]", report + "\n]", report + "\n  {", "# Example\n  " + denial,
    "  # Example\n  " + denial, "  ```json\n  " + denial + "\n  ```", "Usage: sample show\n  " + denial,
    "Loading...\n  {\n    \"data\":\n    " + denial])
    expect(commandError(output, 1)?.reason, output).not.toBe("denied");
});

it("明确的服务拒绝可以带资源路径，系统错误和单独的文件路径仍不能认成服务拒绝", () => {
  for (const output of [
    '{"ok":false,"status":403,"error":{"code":"PERMISSION_DENIED","message":"permission denied: /projects/alpha"}}',
    '{"ok":false,"message":"permission denied: /projects/alpha","error":{"code":"PERMISSION_DENIED"}}',
    '{"error":{"code":"AccessDenied","message":"cannot read /projects/alpha"}}',
    '{"httpStatus":403,"error":"permission denied: /projects/alpha"}',
    "HTTP 403 Forbidden: cannot read /projects/alpha",
  ]) expect(commandError(output, 1), output).toMatchObject({ reason: "denied" });
  for (const output of [
    '{"error":{"message":"permission denied: /tmp/state"}}',
    '{"error":{"code":"AccessDenied","message":"EACCES: permission denied, open /tmp/state"}}',
    '{"status":403,"error":"[Errno 13] Permission denied: /tmp/state"}',
    '{"status":403,"error":"permission denied: ../state"}',
    "HTTP 403 Forbidden: permission denied: C:\\sample",
    "HTTP 403 Forbidden: open /tmp/state: permission denied",
    "HTTP 403 Forbidden: permission denied (publickey)",
  ]) expect(commandError(output, 1), output).toMatchObject({ reason: "failed", definitive: true });
});
it("an HTTP 400 error object whose own message says access was denied is a denial", () => {
  expect(commandError('{"ok":false,"error":{"status":400,"message":"permission denied: apply for permission: '+link+'"}}',1)).toMatchObject({reason:"denied",applyUrl:link});
  expect(commandError('{"ok":false,"error":{"status":400,"message":"invalid page size"}}',1)).toMatchObject({reason:"failed",definitive:true});
});

it("外层的明确系统或网络故障优先于同级 error 里的通用拒绝", () => {
  for (const detail of [{ code: "EACCES" }, { message: "open ./state: permission denied" }, { code: "ECONNRESET" }, { message: "Connection reset by peer" },
    { code: 503 }, { code: "504" }, { message: "HTTP 503" }, { message: "HTTP/1.1 500" }, { code: "PERMISSION_DENIED", message: "HTTP 503" }])
    for (const error of ["Permission denied", { code: "PERMISSION_DENIED" }])
      for (const exit of [0, 1]) {
        const output = JSON.stringify({ ok: false, ...detail, error });
        expect(commandError(output, exit), output).toMatchObject({ reason: "failed", definitive: true, applyUrl: null });
      }
  for (const status of [400, 403]) {
    const output = JSON.stringify({ ok: false, status, error: { code: "PERMISSION_DENIED", applyUrl: link } });
    expect(commandError(output, 1)).toMatchObject({ reason: "denied", applyUrl: link });
  }
});

it("退出码 0、JSON 后面还有正文的是文档，里面的示例不算这次的结果", () => {
  const guide = '# 用法\n失败时返回：\n```json\n{"ok":false,"error":{"code":"NoPermission","message":"permission denied"}}\n```\n然后重试。\n';
  expect(commandError(guide, 0)).toBeUndefined();
  expect(commandError('正在查询…\n{"ok":false,"error":{"code":"NoPermission"}}\n[omem] 已提示\n', 0)?.reason).toBe("denied");
  expect(commandError(guide, 1)).toBeUndefined();
  for (const heading of ["返回示例：", "用法示例:", "Examples:", "Sample response:", "Response example:", "Example response:", "例如："]) {
    for (const exit of [0, 1]) {
      expect(commandError(heading + '\n{"ok":false,"error":{"code":"NoPermission"}}', exit), heading).toBeUndefined();
    }
  }
  expect(commandError('Example API error: Access denied', 1)?.reason).toBe("denied");
});

it("只取调用本身的错误对象或最后一条服务诊断，忽略命令进度、颜色和嵌套提示", () => {
  for (const output of [
    '正在查询\n✗ Sample API error: Permission Denied\n[omem] 原因未明',
    '\x1b[31m[2026-01-01 00:00:00] ERROR: HTTP 403: {}\x1b[0m',
    '✗ Sample API error: code: 123, type: AccessForbidden, msg: no permission\nPlease request access.\nSee help.',
    '[example] ERROR: HTTP 403: {}',
    'HTTP/1.1 403 Forbidden', '403 Forbidden', 'Error: Access Denied', '失败：没有访问权限',
    '{"type":"error","message":"request failed: HTTP 403 forbidden"}',
    '{"success":false,"error":{"code":"PERMISSION_DENIED"}}',
    '{"message":"You are not authorized to perform this action"}',
    '{"isError":true,"content":[{"type":"text","text":"You are not authorized to perform this action"}]}',
    '{"ok":false,"error":{"message":"无权访问该资源"}}',
  ]) expect(commandError(output, 1), output).toMatchObject({ reason: "denied", definitive: true });
  for (const output of [
    "log: HTTP 403", "returned 403 rows", "### 无权限\nHTTP 403", "HTTP 403\ncompleted",
    '[omem] 这条命令失败了。请检查没有权限等情况。', '{"error":{"message":"[omem] 没有权限"}}',
    '{"items":[{"message":"HTTP 403"}]}', '{"status":"error","data":{"reason":"forbidden"},"error":"invalid"}',
    '{"rows":[\nHTTP 403', 'EACCES: permission denied', "open /tmp/output: permission denied",
    "Permission denied (publickey).", 'Error: permission denied', 'Error: forbidden text in a document\nconnection reset',
  ]) expect(commandError(output, 1)?.reason, output).not.toBe("denied");
  expect(commandError('HTTP 403', 0)).toBeUndefined();
});

it("认证拒绝、令牌过期、限流和文件系统错误不能触发权限重查", () => {
  for (const s of ["✗ Sample API error: Unauthorized Error", "401 Unauthorized: token expired", "code=401 登录已过期",
    '错误: {"role":"x"} (errno=401, id=2)', '{"ok":false,"error":{"code":"TOKEN_EXPIRED","message":"forbidden"}}',
    '{"status":401,"error":{"message":"access denied"}}', '{"error":{"message":"Unauthorized: permission denied"}}',
    "HTTP 403: token expired", "Error: 403 Forbidden: authentication required", "HTTP 403 登录已失效",
    'Error: HTTP 403: {"error":{"code":"TOKEN_EXPIRED"}}', 'HTTP/1.1 403 Forbidden: {"code":"TOKEN_EXPIRED"}',
    '{"ok":false,"status":403,"error":"Invalid access token"}'])
    expect(commandError(s, 1), s).toMatchObject({ reason: "failed", authentication: true });
  for (const s of ["Error: HTTP 429: permission denied", '{"status":429,"error":{"message":"permission denied"}}',
    "HTTP 403: rate limit exceeded", "HTTP/1.1 403 Forbidden: too many requests",
    '[example] ERROR: HTTP 403: {"error":{"code":429}}', '✗ Sample API error: HTTP 403: {"status":429}',
    '{"ok":false,"status":403,"error":{"code":"RATE_LIMITED","message":"permission denied"}}'])
    expect(commandError(s, 1), s).toMatchObject({ reason: "failed", limited: true });
  for (const s of ['{"error":"open /tmp/a: permission denied"}', "EPERM: operation not permitted",
    '{"ok":false,"error":{"message":"EACCES: permission denied"}}', "Error: [Errno 13] Permission denied: 'settings.json'",
    '{"ok":false,"error":{"message":"[Errno 13] Permission denied: settings.json"}}',
    '{"ok":false,"status":500,"error":{"code":"AccessDenied"}}'])
    expect(commandError(s, 1), s).toMatchObject({ reason: "failed", definitive: true });
});

it("只按终端实际报错解读包装内的错误码，不从正文或日志示例取证", () => {
  expect(commandError('HTTP 400 Bad Request: {"error":{"code":"PERMISSION_DENIED"}}', 1)).toMatchObject({ reason: "denied" });
  expect(commandError('HTTP 400: {"data":{"code":"PERMISSION_DENIED"}}', 1)).toMatchObject({ reason: "failed" });
  expect(commandError('HTTP 401: {"error":{"code":"PERMISSION_DENIED"}}', 1)).toMatchObject({ authentication: true });
  const line = 'Error: HTTP 403: {"error":{"code":"TOKEN_EXPIRED"}}';
  for (const text of ["log: " + line, line + "\ncompleted", "### 示例\n" + line])
    expect(commandError(text, 1), text).toBeUndefined();
  expect(commandError(line, 0)).toBeUndefined();
  expect(commandError('Error: HTTP 403: {"data":{"message":"token expired"}}', 1)).toMatchObject({ reason: "denied" });
  expect(commandError('{"ok":true,"data":{"error":"connect ETIMEDOUT"}}', 0)).toBeUndefined();
});

it("HTTP 状态带原因短语时，终端、JSON 和 MCP 读到同一份服务错误", () => {
  for (const [status, prefix] of [[400, "HTTP 400 Bad Request"], [403, "HTTP/1.1 403 Forbidden"], [403, "API returned error status 403"]] as const) {
    for (const [error, expected] of [
      [{ code: "TOKEN_EXPIRED" }, { reason: "failed", authentication: true }],
      [{ code: "PERMISSION_DENIED", applyUrl: link }, { reason: "denied", applyUrl: link }],
    ] as const) {
      const message = prefix + ": " + JSON.stringify({ error });
      for (const output of [message, JSON.stringify({ ok: false, error: { message } }),
        JSON.stringify({ ok: false, status, message }),
        JSON.stringify({ isError: true, content: [{ type: "text", text: message }] })])
        expect(commandError(output, 1), output).toMatchObject(expected);
    }
  }
  const message = 'HTTP 400 Bad Request: {"data":{"code":"PERMISSION_DENIED"}}';
  expect(commandError(mcp({ message }), 1)).toMatchObject({ reason: "failed" });
  expect(commandError("# Example\n" + message, 1)).toBeUndefined();
  const outer = { ok: false, status: 403, message: 'HTTP 403 Forbidden: {"code":"PERMISSION_DENIED"}', applyUrl: link };
  expect(commandError(JSON.stringify(outer), 1)).toMatchObject({ reason: "denied", applyUrl: link });
});

it("JSON 后的独立末行错误只阻止换登录，不把正文当作权限或登录证据", () => {
  const progress = '开始查询\n{"rows":[{"message":"permission denied"}]}\n';
  for (const line of ["HTTP 401", "retrying\nHTTP 401", "HTTP 503", "Error: socket hang up", "EACCES: permission denied, open '/tmp/a'"]) {
    const text = progress + line + "\n[omem] 已提示\n";
    expect(commandError(text, 1), line).toMatchObject({ reason: "failed", definitive: true, applyUrl: null });
    expect(commandError(text, 0), line).toBeUndefined();
  }
  for (const line of ["log: HTTP 401", "HTTP 503\nend of report", '{"message":"EACCES: permission denied"}'])
    expect(commandError(progress + line, 1), line).toBeUndefined();
  expect(commandError(progress + "HTTP 403 Forbidden", 1)?.reason).not.toBe("denied");
});

it("具名的读取拒绝要有明确服务错误，末行原因码可以否决重查", () => {
  const denied = "✗ Sample API error: Read Permission Denied";
  const auth = "Reason code: service/unauthorized";
  const limited = "reason_code=service/rate_limited";
  for (const text of [denied, "RPC error: View permission denied.", "Server error: list_permission_denied"]) {
    expect(commandError(text, 1)).toMatchObject({ reason: "denied", definitive: true });
    expect(commandError(text, 0)).toBeUndefined();
  }
  for (const text of [auth, "reason code: Unauthenticated", denied + "\n" + auth, "status: 403\n" + auth]) {
    expect(commandError(text, 1)).toMatchObject({ reason: "failed", authentication: true });
    expect(commandError(text, 0)).toBeUndefined();
  }
  expect(commandError(denied + "\n" + limited, 1)).toMatchObject({ reason: "failed", limited: true });
  for (const row of ["Read permission denied", "API error: File Permission Denied", "log: " + auth, "API error: Read permission denied in an example",
    "### Usage\n" + auth, "open /tmp/state: Read Permission Denied", "log: " + denied, "Reason code: service/unauthorized\nDone"]) {
    expect(commandError(row, 1)?.reason).not.toBe("denied");
    expect(commandError(row, 1)?.authentication).not.toBe(true);
  }
});

it("API 首行的拒绝不能盖过明确的末行故障，也不从后续说明推断拒绝", () => {
  const denied = "API error: Access denied\n";
  for (const tail of ["HTTP 401 Unauthorized", "HTTP 429", "HTTP 503", "Error: EACCES", "Error: socket hang up"])
    expect(commandError(denied + tail, 1), tail).toMatchObject({ reason: "failed", definitive: true, applyUrl: null });
  expect(commandError(denied + "See help for HTTP 401.", 1)).toMatchObject({ reason: "denied" });
  expect(commandError("API error: invalid request\nHTTP 403 Forbidden", 1)?.reason).not.toBe("denied");
  expect(commandError(denied + "HTTP 401", 0)).toBeUndefined();
  for (const intro of ["Loading...", "[info] Calling service", "等待响应…"]) {
    expect(commandError(intro + "\n" + denied + "Please request access.", 1)).toMatchObject({ reason: "denied" });
    expect(commandError(intro + "\n" + denied + "HTTP 401", 1)).toMatchObject({ reason: "failed", authentication: true });
  }
  for (const intro of ["### Usage", "Query results", "HTTP 401", "Error: EACCES", "Example response:"])
    expect(commandError(intro + "\n" + denied + "Please request access.", 1)?.reason).not.toBe("denied");
});

it("两个完整输出都报拒绝，没换行也认得，并优先保留明确的故障", () => {
  const error = (out: string, err: string, output = out + err, code = 1) =>
    executionError({ output, code, stdout: Buffer.from(out).toString("base64"), stderr: Buffer.from(err).toString("base64") });
  const primary = '{"error":{"message":"permission denied","applyUrl":"' + link + '"}}', refusal = "Error: Access denied\n";
  expect(error(primary, refusal)).toMatchObject({ reason: "denied", applyUrl: link });
  expect(error(primary, refusal.trim(), refusal.trim() + primary)).toMatchObject({ reason: "denied", applyUrl: link });
  for (const text of ['{"partial":', '{"rows":[]}', "### Usage\n" + primary, "loading…"]) {
    expect(error(text, refusal), text).toMatchObject({ reason: "failed", definitive: true });
    expect(error(text, refusal.trim(), refusal.trim() + text), text).toMatchObject({ reason: "failed", definitive: true });
  }
  expect(error(primary, refusal, "other" + primary + refusal)).toMatchObject({ reason: "failed", definitive: true });
  for (const fault of ["HTTP 401", "HTTP 429", "HTTP 503", "EACCES: permission denied", "Error: socket hang up"]) {
    for (const sep of ["", "\n"]) {
      expect(error(fault + sep, refusal), fault).toMatchObject({ reason: "failed", definitive: true });
      expect(error(primary + sep, fault), fault).toMatchObject({ reason: "failed", definitive: true });
    }
  }
  expect(error(primary, refusal, primary + refusal, 0)).toBeUndefined();
});

it("成功退出只对已确认的错误信封复核冲突，不凭单独一条日志建立拒绝", () => {
  const error = (out: string, err: string, output: string) =>
    executionError({ output, code: 0, stdout: Buffer.from(out).toString("base64"), stderr: Buffer.from(err).toString("base64") });
  const denial = '{"ok":false,"error":{"code":"PERMISSION_DENIED"}}\n';
  const row = '{"code":"PERMISSION_DENIED","message":"access denied"}\n';
  for (const success of ['{"ok":true}', '{"success":true}', '{"isError":false}']) {
    for (const ending of ["", "\n"]) {
      const out = success + ending, err = denial.trim() + ending;
      for (const output of [out + err, err + out]) {
        expect(error(out, err, output)).toMatchObject({ reason: "failed", definitive: true });
        expect(error(err, out, output)).toMatchObject({ reason: "failed", definitive: true });
      }
    }
  }
  for (const fault of ["HTTP 401 Unauthorized\n", "HTTP 429\n", "HTTP 503\n", "EACCES: permission denied\n"]) {
    for (const [a, b] of [[fault, denial], [denial, fault]] as const) {
      expect(error(a, b, fault + denial), fault).toMatchObject({ reason: "failed", definitive: true });
      expect(error(a, b, denial + fault), fault).toMatchObject({ reason: "failed", definitive: true });
    }
    expect(error(row, fault, fault + row)).toBeUndefined();
    expect(error(denial, fault, "progress\n" + denial)?.reason).toBe("denied");
  }
  expect(error(denial, "progress\n", "progress\n" + denial)?.reason).toBe("denied");
  expect(error(row, "HTTP 403\n", "HTTP 403\n" + row)).toBeUndefined();
});

it("区分拼接与单独的错误流，只允许单独的诊断阻止重查", () => {
  const error = (output: string, stderr: string, code = 1) =>
    executionError({ output, code, stderr: Buffer.from(stderr).toString("base64") });
  const refused = '{"error":{"code":"PermissionDenied"}}';
  for (const tail of ["HTTP 403 Forbidden", "API error: Permission denied"]) {
    const json = '{"error":{"message":"permission denied","applyUrl":"' + link + '"}}';
    expect(error(json + "\n" + tail, tail)).toMatchObject({ reason: "denied", applyUrl: link });
    expect(error('{"rows":[]}\n' + tail, tail)).toMatchObject({ reason: "failed", definitive: true });
  }
  for (const tail of ["HTTP 401", "HTTP 429", "HTTP 503", "EACCES: permission denied", "Reason code: service/unauthorized"])
    expect(error(refused + "\n" + tail, tail), tail).toMatchObject({ reason: "failed", definitive: true });
  expect(error("HTTP 401\n" + refused, "HTTP 401\n")).toMatchObject({ reason: "failed", authentication: true });
  expect(error("HTTP 429\n" + refused, "HTTP 429\n")).toMatchObject({ reason: "failed", limited: true });
  expect(error(refused, refused)).toMatchObject({ reason: "denied" });
  expect(error('{"partial":HTTP 403', "HTTP 403")).toMatchObject({ reason: "failed", definitive: true });
  expect(error('{"ok":true}', "HTTP 401", 0)).toBeUndefined();
  const long = "文".repeat(25_000) + "\nHTTP 503";
  expect(commandStreamTail(Buffer.from(long).toString("base64"))).toEqual(long.slice(-20_000));
  expect(error("incomplete result", long)).toMatchObject({ reason: "failed", definitive: true });
});
