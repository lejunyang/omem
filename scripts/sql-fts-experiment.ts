// 隔离的 TextIndex 排序试验；只使用本文件的虚构夹具，不接应用执行路径。
import {openSqliteFile,all,run,exec} from '../src/core/db.ts';
import {findPostgres,withPostgres} from './sql-pg-check.ts';
import {indexText,matchQuery} from '../src/search/tokenize.ts';
import {pgLiteral} from './sql-pg-diff.ts';
const docs=Array.from({length:40},(_,i)=>({id:i+1,title:['退款金额 订单行','凭据授权 访问权限','事务提交 冲突写入','原件检索 引用定位','Wiki 页面 版本链'][i%5],body:['订单退款金额按订单行计算，冲突后再次提交。','凭据授权允许访问资源，权限按用户隔离。','事务提交失败会回滚，更新与插入需要检查冲突。','原件检索通过引用定位正文与标题，支持退款问题。','Wiki 页面保存版本链，记忆更正保留引用。'][i%5]+' '+['sqlQuery json_extract','returning onConflict','syncKey bigint','引用 退款','权限 事务'][Math.floor(i/5)%5]}));
const queries=['退款','订单金额','凭据权限','事务冲突','原件引用','页面版本','sqlQuery','json_extract','syncKey','refundPayment','事务 退款','权限 引用'];
const pgTools=findPostgres();
if(!pgTools || process.platform==='win32') { console.error('需要支持临时 Unix socket 的 PostgreSQL；跳过'); process.exit(78); }
const db=openSqliteFile(':memory:');
try{
 exec(db,"create virtual table docs using fts5(title,body)");
 for(const d of docs)run(db,'insert into docs(rowid,title,body) values(?,?,?)',d.id,indexText(d.title),indexText(d.body));
 await withPostgres(pgTools,async pg=>{
  await pg.psql("create table docs(id bigint primary key,title tsvector,body tsvector)",true);
  await pg.psql(docs.map(d=>"insert into docs values("+d.id+",to_tsvector('simple',"+pgLiteral(indexText(d.title))+"),to_tsvector('simple',"+pgLiteral(indexText(d.body))+"));").join('\n'),true);
  const results=[];
  for(const q of queries){
   const query=matchQuery(q);const chosen=query?.match(/"([^"]+)"/g)?.map(t=>t.slice(1,-1))??[];
   const sq=all<{rowid:number}>(db,'select rowid from docs where docs match ? order by bm25(docs,4,1),rowid limit 10',query).map(r=>r.rowid);
   // Production matchQuery uses exact OR terms; no prefix in this experiment.
   const tsq=chosen.map(t=>"'"+t.replaceAll("'","''")+"'").join(' | ');
   const out=await pg.psql("select id from docs where (title || body) @@ to_tsquery('simple',"+pgLiteral(tsq)+") order by ts_rank('{0.25,0.25,0.25,1}'::real[],setweight(title,'A') || setweight(body,'D'),to_tsquery('simple',"+pgLiteral(tsq)+")) desc,id limit 10",true);
   const ids=out.stdout.trim()?out.stdout.trim().split('\n').map(Number):[];
   results.push({query:q,sqlite:sq,postgres:ids,overlap:sq.filter(i=>ids.includes(i)).length,denominator:Math.max(sq.length,ids.length)});
  }
  console.log(JSON.stringify({documents:docs.length,queries:queries.length,titleBodyWeights:[4,1],results},null,2));
 });
}finally{db.close();}
