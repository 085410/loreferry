// Validate a scoped MCP token against another populated library belonging to the same test account.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
const origin=process.env.LOREFERRY_PUBLIC_URL;
if(new URL(origin).hostname!=='127.0.0.1')throw Error('Use a disposable local deployment');
const {cookie,id}=JSON.parse(fs.readFileSync(process.env.REAL_RAG_PRIVATE_DIR+'/session.json'));
async function api(path,method='GET',body){
  const form=body instanceof FormData;
  const r=await fetch(origin+'/api'+path,{method,headers:{cookie,...(body&&!form?{'content-type':'application/json'}:{})},body:form?body:body?JSON.stringify(body):undefined});
  assert(r.ok,path+' HTTP '+r.status);return r.status===204?null:r.json();
}
const second=await api('/knowledge-bases','POST',{name:'Independent appendix'});
const docs='/knowledge-bases/'+second.id+'/documents';
const form=new FormData();form.append('files',new Blob(['The appendix records the synthetic kettle certificate number LF-4827.']),'appendix.txt');
await api(docs,'POST',form);
let ready=false;
for(let n=0;n<180;n++){if((await api(docs)).some(d=>d.status==='ready')){ready=true;break;}await wait(500);}
assert(ready);
const query='What is the kettle certificate number?';
const own=await api('/search','POST',{query,knowledgeBaseIds:[second.id]});
assert(own.results[0]?.text.includes('LF-4827'));
const token=await api('/tokens','POST',{name:'Scoped evaluation',scope:{knowledgeBaseIds:[id]}});
async function call(name,args){
  const r=await fetch(origin+'/mcp',{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer '+token.token},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  return (await r.json()).result;
}
try{
  const hidden=await call('search',{query,knowledgeBaseIds:[second.id]});
  const read=await call('fetch_evidence',{evidenceId:own.results[0].id});
  assert.equal(hidden.structuredContent?.results.length,0);
  assert.equal(read.isError,true);
  const f=process.env.REAL_RAG_REPORT,r=JSON.parse(fs.readFileSync(f));
  r.mcp.populatedOutsideScope={document:'appendix.txt',ownerCanRetrieve:true,scopedSearchHits:0,scopedEvidenceToolError:true};
  fs.writeFileSync(f,JSON.stringify(r,null,2)+'\n');
}finally{await api('/tokens/'+token.id,'DELETE');}
