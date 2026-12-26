import { dbTurn } from "../../../core/db.ts";
import type { FastifyInstance } from "fastify";
import { Readable } from "node:stream";
import type { App } from "../../../core/app.ts";
import { HttpError } from "../../../core/util.ts";
import { who } from "../../http/request.ts";
import { OWNER } from "../../../core/users.ts";
import { forwardBound, ownModels, setSourceSwitch, personalSourceViews, saveModelDefault } from "../credentials/member-models.ts";
export function registerMemberModelRoutes(server:FastifyInstance,app:App) {
  server.get("/api/ai/member-sources",async req=>({sources:await personalSourceViews(app,who(req))}));
  server.put<{Params:{id:string}}>("/api/ai/member-sources/:id",async req=>{
    if (who(req)!==OWNER) throw new HttpError(403,"仅所有者可以修改");
    await setSourceSwitch(app,req.params.id,req.body);return {sources:await personalSourceViews(app,who(req))};
  });
  server.put<{Params:{id:string}}>("/api/ai/member-sources/:id/defaults", async req =>
    saveModelDefault(app, req.params.id, who(req), req.body));
  server.get<{Params:{id:string}}>("/api/ai/member-sources/:id/models",async req=>dbTurn(async () => ownModels(app,req.params.id,who(req))));
  server.post<{Params:{format:string}}>("/api/ai/member-relay/v1/:format",{bodyLimit:32*1024*1024},async(req,reply)=>{
    const auth=req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1]??req.headers["x-api-key"];
    if(typeof auth!=="string" || !auth) throw new HttpError(401,"无有效会话");
    const body=req.body;if(!body || typeof body!=="object" || Array.isArray(body)) throw new HttpError(400,"无效的模型请求");
    const gone=new AbortController();
    reply.raw.once("close",()=>gone.abort());
    let r:Response;
    try { r=await forwardBound(app,auth,req.params.format,body as Record<string,unknown>,gone.signal); }
    catch(e) { if (e instanceof HttpError) throw e; throw new HttpError(502,"模型来源暂不可用"); }
    if(!r.ok) { await r.body?.cancel();return reply.code(r.status>=400 && r.status<600?r.status:502).send({error:{message:"模型供应方拒绝或未完成请求"}}); }
    const mime=r.headers.get("content-type")?.split(";")[0];
    if(mime!=="application/json" && mime!=="text/event-stream") {await r.body?.cancel();throw new HttpError(502,"模型供应方返回了不支持的内容");}
    return reply.code(r.status).header("content-type",mime).header("cache-control","no-store").send(r.body?Readable.fromWeb(r.body as import("node:stream/web").ReadableStream):"");
  });
}
