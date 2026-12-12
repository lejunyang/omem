import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { collectInventory } from './sql-inventory.ts';

export interface InsertConsumer { file:string; line:number; statementLine?:number; valueLine:number; function?:string; used:boolean; conflict:boolean }
/** Follow lastInsertRowid back to run/statement.run, including a local result.
 * Returned helpers whose application callers all discard the result are listed
 * separately. This audit reads source only; it never opens application data. */
export function insertConsumers(root=process.cwd()):InsertConsumer[] {
  const inventory=collectInventory(root);
  const files=[...new Set(inventory.entryCalls.map(x=>x.file))].filter(f=>f.startsWith('src/')&&!['src/core/db.ts','src/kernel/db/sql-record.ts'].includes(f));
  const sources=files.map(file=>({file,source:ts.createSourceFile(file,readFileSync(resolve(root,file),'utf8'),ts.ScriptTarget.Latest,true)}));
  const callers=new Map<string,boolean[]>();
  const walk=(node:ts.Node,fn:(n:ts.Node)=>void)=>{fn(node);ts.forEachChild(node,n=>walk(n,fn));};
  for(const {source} of sources) walk(source,n=>{
    if(ts.isCallExpression(n)&&ts.isIdentifier(n.expression)) {
      const name=n.expression.text;
      (callers.get(name)??callers.set(name,[]).get(name)!).push(!ts.isExpressionStatement(n.parent));
    }
  });
  const result:InsertConsumer[]=[];
  for(const {file,source} of sources) walk(source,node=>{
    if(!ts.isPropertyAccessExpression(node)||node.name.text!=='lastInsertRowid')return;
    let enclosing:ts.Node=node;
    while(enclosing.parent&&!ts.isFunctionLike(enclosing)&&!ts.isSourceFile(enclosing))enclosing=enclosing.parent;
    const name=ts.isFunctionDeclaration(enclosing)?enclosing.name?.text:undefined;
    let expression:ts.Node=node.expression;
    if(ts.isIdentifier(expression)) {
      const variables:ts.VariableDeclaration[]=[];
      const variable=expression.text;
      walk(enclosing,n=>{if(ts.isVariableDeclaration(n)&&ts.isIdentifier(n.name)&&n.name.text===variable&&n.initializer&&n.pos<node.pos)variables.push(n);});
      expression=variables.at(-1)?.initializer??expression;
    }
    let run:ts.CallExpression|undefined;
    walk(expression,n=>{if(ts.isCallExpression(n)&&(ts.isIdentifier(n.expression)&&n.expression.text==='run'||ts.isPropertyAccessExpression(n.expression)&&n.expression.name.text==='run'))run=n;});
    if(!run)return;
    let returned:ts.Node=node;
    while(returned.parent&&returned!==enclosing&&!ts.isReturnStatement(returned))returned=returned.parent;
    let statementLine:number|undefined;
    if(ts.isPropertyAccessExpression(run.expression)&&ts.isIdentifier(run.expression.expression)) {
      const variable=run.expression.expression.text;
      walk(source,n=>{if(ts.isVariableDeclaration(n)&&ts.isIdentifier(n.name)&&n.name.text===variable&&n.initializer&&n.pos<node.pos)statementLine=source.getLineAndCharacterOfPosition(n.getStart(source)).line+1;});
    }
    const calls=name?callers.get(name):undefined;
    result.push({file,line:source.getLineAndCharacterOfPosition(run.getStart(source)).line+1,statementLine,valueLine:source.getLineAndCharacterOfPosition(node.getStart(source)).line+1,function:name,
      used:!ts.isReturnStatement(returned)||!calls?.length||calls.some(Boolean),conflict:/\bor\s+(?:ignore|replace)\b|\bon\s+conflict\b/i.test(run.getText(source))});
  });
  return result;
}
