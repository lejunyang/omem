import { createSpace } from "../../../../../src/core/spaces.ts";
import { describe, expect, it } from "vitest";
import { testApp } from "../../../../helpers.ts";
import { all, one, run } from "../../../../../src/core/db.ts";
import { sourceText, upsertSource } from "../../../../../src/context/sources/store.ts";
import { terms } from "../../../../../src/context/search/tokenize.ts";
import { textIndex } from "../../../../../src/context/search/text-index.ts";
import { listFindings } from "../../../../../src/context/sources/findings.ts";
import { RECALLED, recallLarkMaterial } from "../../../../../src/adapters/channels/lark/messages/recall-material.ts";
import { messageResourceFile, persistChatMessages, sourceMessages, storeMessages, type LarkMessage, type ResourceRef } from "../../../../../src/adapters/channels/lark/messages/lark-messages.ts";
import { readChatHistory } from "../../../../../src/adapters/channels/lark/bot/lark-bot-history.ts";

const chatId="oc_demo", input={chatId,spaceId:"personal",name:"讨论群"};
const msg = (id:string, content:string, extra:Partial<LarkMessage>={}):LarkMessage => ({message_id:id,chat_id:chatId,create_time:"1760000000000",msg_type:"text",content,sender:{id:"ou_demo",name:"小林"},...extra});
const word="removethisword";
const old=msg("om_demo",word+"」: sensitive https://tenant.larkoffice.com/docx/documentexample", {
  raw_content:JSON.stringify({text:word}), mentions:[{id:"ou_m",name:"小王"}], reactions:["x"],
});
const reply=msg("om_reply","保留回复",{reply_to:old.message_id});
const history=(app:Awaited<ReturnType<typeof testApp>>, items:unknown[])=>readChatHistory(app,{im:{message:{list:async()=>({data:{items}})}}},{chatId});
describe("飞书撤回同步到已采集的材料",()=>{
  it("clears body, index, structured rows, previews and resources; preserves other lines, scope and citations",async()=>{
    const app=await testApp();
    const other = (await upsertSource(app,{kind:"chat",uri:"lark:oc_other",spaceId:"personal",title:"另一群",text:"未撤回 (om_demo)"})).id;
    const id=(await persistChatMessages(app,{...input,messages:[old,reply],resources:new Map([[old.message_id,{img_demo:{type:"image",file:"unused"}}]])})).id!;
    const privateSpace = (await createSpace(app,{name:"另一空间",id:"member-copy"})).id;
    const copy = (await persistChatMessages(app,{...input,spaceId:privateSpace,userId:"another-member",messages:[old,reply]})).id!;
    expect(copy).not.toBe(id);
    const privateCopyText = (await sourceText(app,copy)).replace("保留回复", "成员看到的内容");
    await upsertSource(app,{spaceId:privateSpace,kind:"chat",uri:"lark:"+chatId,title:"讨论群",text:privateCopyText});

    const archive=(await upsertSource(app,{kind:"chat",uri:"lark:oc_demo@2026-10",spaceId:"personal",title:"历史",text:"独立记录\n原文 (om_demo)"})).id;
    const ref=`src:${id}#L1-L1`;
    await run(app.db,"insert into page_cites(page_id,source_id,line_start,line_end) values(?,?,1,1)","personal/demo",id);
    await run(app.db,`insert into source_findings(id,source_id,kind,summary,refs,"by",created_at,updated_at) values(?,?,?,?,?,?,?,?)`,
      "sf_demo",id,"info",word,JSON.stringify([ref]),"tester","2026-01-01","2026-01-01");
    expect((await sourceText(app,id)).split(word)).toHaveLength(3);
    const chunks=async (w:string)=>await (await textIndex(app)).query("chunk",{terms:terms(w),limit:10});
    expect((await chunks(word)).length).toBeGreaterThan(0);
    // Check the material through Feishu history, not just by calling its storage primitive.
    await history(app,[{chat_id:chatId,message_id:"om_demo",deleted:true}]);
    const text=await sourceText(app,id);
    expect(text).not.toContain(word); expect(text).not.toContain("sensitive"); expect(text.split("\n")).toHaveLength(2);
    expect(text).toContain("保留回复 (om_reply)");
    expect(await sourceText(app,copy)).not.toContain(word);
    expect(await sourceText(app,copy)).toContain("成员看到的内容");
    expect(await sourceText(app,other)).toBe("未撤回 (om_demo)");
    expect(await sourceText(app,archive)).toBe(`独立记录\n${RECALLED} (om_demo)`);
    expect((await sourceMessages(app,id)).messages.find(m=>m.id===old.message_id)).toMatchObject({content:RECALLED,line:1,resources:{},mentions:[],reactions:[]});
    expect(await one(app.db,"select raw_content from lark_messages where message_id=?",old.message_id)).toEqual({raw_content:null});
    expect(await one(app.db,"select 1 from lark_doc_links where message_id=?",old.message_id)).toBeUndefined();
    expect(await one(app.db,"select 1 from chunks where instr(text,?)>0",word)).toBeUndefined();
    expect(await all(app.db,"select state from cite_anchors where source_id=? order by holder",id)).toEqual([{state:"changed"},{state:"changed"}]);
    expect(await listFindings(app,"owner",{source:id})).toEqual([]);
    expect(await one(app.db,"select retracted from source_findings where revises='sf_demo'")).toEqual({retracted:1});
    expect(await messageResourceFile(app,old.message_id,"img_demo")).toBeNull();
    expect((await persistChatMessages(app,{...input,messages:[old]})).status).toBe("unchanged");
    await storeMessages(app,chatId,[old],{}); await recallLarkMaterial(app,chatId,old.message_id);
    expect(await sourceText(app,id)).toBe(text);
    expect((await sourceMessages(app,id)).messages.find(m=>m.id===old.message_id)?.content).toBe(RECALLED);
    expect(await chunks(word)).toEqual([]);
  });
  it("retires the withdrawn attachment, the bot conversation's copy and memories resting only on it",async ()=>{
    const app=await testApp();
    const att=(await upsertSource(app,{kind:"doc",uri:`lark:${chatId}/${old.message_id}/file_k/plan.pdf`,spaceId:"personal",title:"plan.pdf",text:word+" 附件正文"})).id;
    const shared=(await upsertSource(app,{kind:"doc",uri:`lark:${chatId}/same.pdf`,spaceId:"personal",title:"same.pdf",text:"两条消息都发过"})).id;
    const later=msg("om_later","又发了一次");
    const id=(await persistChatMessages(app,{...input,messages:[old,reply,later],resources:new Map<string,Record<string,ResourceRef>>([
      [old.message_id,{file_k:{type:"file",file:"unused",sourceId:att},file_s:{type:"file",file:"unused",sourceId:shared}}],
      [later.message_id,{file_s:{type:"file",file:"unused",sourceId:shared}}]])})).id!;
    await run(app.db,"insert into conversations(id,space_id,channel,title,external_id,created_at,updated_at) values('c_demo','personal','lark','讨论群',?,'2026-01-01','2026-01-01')",chatId+"#omt_topic");
    await run(app.db,"insert into messages(id,conversation_id,role,text,meta,created_at) values('m_q','c_demo','user',?,?,'2026-01-01')",word+" 问题",JSON.stringify({externalId:old.message_id}));
    await run(app.db,"insert into messages(id,conversation_id,role,text,meta,created_at) values('m_k','c_demo','user','别的问题',?,'2026-01-01')",JSON.stringify({externalId:later.message_id}));
    const mem=(mid:string,refs:string[])=>run(app.db,"insert into memories(id,space_id,kind,content,source_refs,created_at,updated_at) values(?,'personal','fact',?,?,'2026-01-01','2026-01-01')",mid,word,JSON.stringify(refs));
    await mem("mem_only",[`src:${id}#L1`]); await mem("mem_mixed",[`src:${id}#L1`,`src:${id}#L3`]);
    await run(app.db,"insert into distill_nominations(id,kind,conclusion,space_id,refs,created_at,updated_at) values('dn_demo','fact',?,'personal',?,'2026-01-01','2026-01-01')",word,JSON.stringify([`src:${id}#L1`]));
    await run(app.db,"insert into items(id,space_id,kind,title,source_refs,created_at,updated_at) values('it_demo','personal','task','跟进',?,'2026-01-01','2026-01-01')",JSON.stringify([`src:${id}#L1`]));
    await recallLarkMaterial(app,chatId,old.message_id);
    await recallLarkMaterial(app,chatId,old.message_id);
    expect(await all(app.db,"select text from item_events where item_id='it_demo' and actor='host:source-recall'")).toHaveLength(1);
    expect(await one(app.db,"select deleted_at is not null gone, text from sources where id=?",att)).toEqual({gone:1,text:""});
    expect(await one(app.db,"select deleted_at from sources where id=?",shared)).toEqual({deleted_at:null});
    expect(await one(app.db,"select text from messages where id='m_q'")).toEqual({text:RECALLED});
    expect(await one(app.db,"select text from messages where id='m_k'")).toEqual({text:"别的问题"});
    expect(await one(app.db,"select status from memories where id='mem_only'")).toEqual({status:"retracted"});
    expect(await one(app.db,"select status from memories where id='mem_mixed'")).toEqual({status:"active"});
    expect(await all(app.db,"select origin from cite_anchors where holder='mem:mem_mixed' and source_id=?",id)).toEqual([{origin:"recalled"}]);
    expect(await one(app.db,"select status from distill_nominations where id='dn_demo'")).toEqual({status:"insufficient"});
  });
  it("recall before capture survives reopen, does not fabricate a source, and does not drop other chat messages",async ()=>{
    const app=await testApp();
    await recallLarkMaterial(app,chatId,old.message_id);
    const again=await testApp(app.home);
    const got=await persistChatMessages(again,{...input,messages:[old,reply]});
    expect(await sourceText(again,got.id!)).not.toContain(word);
    expect((await sourceMessages(again,got.id!)).messages.map(m=>m.id)).toEqual([reply.message_id]);
    const other="oc_else";
    expect((await persistChatMessages(again,{...input,chatId:other,messages:[{...old,chat_id:other}]})).status).toBe("created");
    expect((await one<{content:string}>(again.db,"select content from lark_messages where chat_id=? and message_id=?",other,old.message_id))?.content).toContain(word);
  });
});
