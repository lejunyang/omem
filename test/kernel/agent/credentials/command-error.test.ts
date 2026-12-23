import { expect, it } from "vitest";
import { commandError, outputFrame } from "../../../../src/kernel/agent/credentials/command-error.ts";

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
});
it("an HTTP 400 error object whose own message says access was denied is a denial", () => {
  expect(commandError('{"ok":false,"error":{"status":400,"message":"permission denied: apply for permission: '+link+'"}}',1)).toMatchObject({reason:"denied",applyUrl:link});
  expect(commandError('{"ok":false,"error":{"status":400,"message":"invalid page size"}}',1)).toMatchObject({reason:"failed",definitive:true});
});

it("退出码 0、JSON 后面还有正文的是文档，里面的示例不算这次的结果", () => {
  const guide = '# 用法\n失败时返回：\n```json\n{"ok":false,"error":{"code":"NoPermission","message":"permission denied"}}\n```\n然后重试。\n';
  expect(commandError(guide, 0)).toBeUndefined();
  expect(commandError('正在查询…\n{"ok":false,"error":{"code":"NoPermission"}}\n[omem] 已提示\n', 0)?.reason).toBe("denied");
  // A failing exit still reads the last frame, whatever follows it.
  expect(commandError(guide, 1)?.reason).toBe("denied");
});
