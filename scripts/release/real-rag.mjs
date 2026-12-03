// Run only against a disposable, isolated installation with the model test service attached.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { digitalPdf, simpleDigitalPdf, scannedPdf } from '../../test/support/pdfFixtures.ts';

const origin = process.env.LOREFERRY_PUBLIC_URL;
const output = process.env.REAL_RAG_REPORT;
if (!origin || new URL(origin).hostname !== '127.0.0.1' || !output || !process.env.REAL_RAG_PRIVATE_DIR)
  throw new Error('Supply a loopback URL, an output filename and a disposable private directory.');
const providerFile = process.env.REAL_RAG_PROVIDER_FILE;
const localConfig = {
  baseUrl: process.env.REAL_RAG_LOCAL_MODEL_URL || 'http://real-model:8080/v1',
  apiKey: randomBytes(32).toString('hex'),
  embeddingModel: 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2',
  embeddingDimensions: 384,
  chatModel: process.env.TEST_CHAT_MODEL || 'Qwen/Qwen2.5-0.5B-Instruct',
};
function readProvider(file, modelField) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('Commercial model credentials must be in a private file.');
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  const endpoint = new URL(settings.baseUrl);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      ![settings.apiKey, settings[modelField]].every(value => typeof value === 'string' && value.trim()) ||
      (settings.embeddingDimensions !== undefined &&
        (!Number.isInteger(settings.embeddingDimensions) || settings.embeddingDimensions < 1))) {
    throw new Error('Supply an authorized OpenAI-compatible HTTPS endpoint, API key, and model ID.');
  }
  return settings;
}
const modelConfig = providerFile ? readProvider(providerFile, 'chatModel') : localConfig;
const embeddingFile = process.env.REAL_RAG_EMBEDDING_PROVIDER_FILE;
const embeddingConfig = embeddingFile ? readProvider(embeddingFile, 'embeddingModel')
  : modelConfig.embeddingModel ? modelConfig : localConfig;
const separateEmbedding = embeddingConfig !== modelConfig;
const mini = embeddingConfig.embeddingModel;
const qwen = modelConfig.chatModel;
const report = { execution: providerFile ? 'commercial-api' : 'local-cpu', models: [mini, qwen],
  embeddingExecution: embeddingConfig === localConfig ? 'local-cpu' : 'commercial-api', documents: [], queries: [], mcp: {} };
const save = () => fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
let lastResponse = null;
const privateFile = process.env.REAL_RAG_PRIVATE_DIR + '/session.json';
let cookie = '';
async function api(path, method = 'GET', body) {
  const form = body instanceof FormData;
  const started = performance.now();
  const response = await fetch(origin + '/api' + path, {
    method, headers: { cookie, ...(body && !form ? { 'content-type': 'application/json' } : {}) },
    body: form ? body : body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(path + ' HTTP ' + response.status + ' ' + (await response.json()).code);
  if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
  if (response.status === 204) return null;
  const received = performance.now();
  const text = await response.text();
  const buffered = performance.now();
  const value = JSON.parse(text);
  lastResponse = { toHeadersMs: Math.round(received - started), bodyMs: Math.round(buffered - received),
    clientJsonMs: Math.round((performance.now() - buffered) * 100) / 100, bytes: Buffer.byteLength(text) };
  return value;
}
const timed = async (work) => {
  const start = performance.now(), value = await work();
  return { value, ms: Math.round(performance.now() - start) };
};
const ident = {name:'Release acceptance', email:'release-'+randomBytes(8).toString('hex')+'@example.test',
  password: randomBytes(24).toString('base64url')};
try {
  await api('/auth/register','POST',ident);
  await api('/auth/login','POST',{email:ident.email,password:ident.password});
  const embedding = { id: mini, kind: 'embedding', dimensions: embeddingConfig.embeddingDimensions };
  const chat = await api('/providers','POST',{kind:'openai',name:'Release model evaluation',
    baseUrl:modelConfig.baseUrl,apiKey:modelConfig.apiKey,
    models: separateEmbedding ? [{id:qwen,kind:'chat'}] : [embedding,{id:qwen,kind:'chat'}]});
  const embeddings = separateEmbedding ? await api('/providers','POST',{kind:'openai',name:'Matched embedding evaluation',
    baseUrl:embeddingConfig.baseUrl,apiKey:embeddingConfig.apiKey,models:[embedding]}) : chat;
  await api('/settings','PUT',{chatModel:{providerId:chat.id,modelId:qwen},embeddingModel:{providerId:embeddings.id,modelId:mini}});
  for (const [kind,modelId,providerId] of [['embedding',mini,embeddings.id],['chat',qwen,chat.id]]) {
    const t=await timed(()=>api('/providers/'+providerId+'/test','POST',{kind,modelId}));
    report[kind]={ok:t.value.ok,dimensions:t.value.dimensions,ms:t.ms};save();
    if (!t.value.ok) throw new Error(kind + ' provider probe did not pass.');
  }
  const kb=await timed(()=>api('/knowledge-bases','POST',{name:'Field operations handbook',description:'Warehouse, expenses and air monitoring procedures.'}));
  const id=kb.value.id, docs='/knowledge-bases/'+id+'/documents';
  fs.writeFileSync(privateFile,JSON.stringify({cookie,id}),{mode:0o600});
  report.createMs=kb.ms;
  const sources=[
    ['cold-chain.txt','Store sealed specimen vials in a refrigerator between two and eight degrees Celsius. The storage unit has a temperature alarm.'],
    ['费用标准.md','# 差旅报销\n\n员工出差结束后应在十五个工作日内提交报销申请，附上行程单和有效发票。'],
    ['transport.md','# Shipping\n\nDuring transit, pack specimen vials in an insulated carrier with chilled gel packs. Log the temperature at departure and arrival.'],
    ['native.pdf',simpleDigitalPdf()],['limits-table.pdf',digitalPdf()],['scan.pdf',scannedPdf()]];
  for(const [name,contents] of sources){
    const buffer=Buffer.from(contents), form=new FormData(); form.append('files',new Blob([buffer]),name);
    const started=performance.now();await api(docs,'POST',form);
    const row={name,bytes:buffer.length,receiptMs:Math.round(performance.now()-started),status:'timeout'};
    for(let i=0;i<500;i++){
      const item=(await api(docs)).find(x=>x.filename===name);
      if(item && ['ready','error'].includes(item.status)){row.status=item.status;row.error=item.error;break;}
      await pause(500);
    }
    row.uploadToIndexMs=Math.round(performance.now()-started);report.documents.push(row);save();
    console.log(name,row.status,row.uploadToIndexMs);
  }
  const queries=[
    ['synonym','How cold should the sample bottles be kept?',['cold-chain.txt']],
    ['cross-document','How should we store and transport specimen vials?',['cold-chain.txt','transport.md']],
    ['zh','差旅费最迟什么时候申请报销？',['费用标准.md']],
    ['en-to-zh','How long after a work trip do I have to claim reimbursement?',['费用标准.md']],
    ['zh-to-en','样品瓶需要冷藏在多少度？',['cold-chain.txt']],
    ['table','What are the PM2.5 daily and annual average values?',['limits-table.pdf','scan.pdf']],
    ['no-evidence','Which planet has the largest moon in the solar system?',[]],
    ['missing-fact','What is the purchase price of the refrigerator used to store specimen vials?',[]],
    ['similar-no-answer','Which temperature sensor model is installed in the insulated shipping carrier?',[]],
    ['chinese-no-answer','差旅报销需要哪家银行提供的信用证明？',[]],
    ['scan','How frequently are air samples collected?',['native.pdf','scan.pdf']],
    ['storage-threshold','What is the highest allowed refrigerator temperature for the vials?',['cold-chain.txt']],
    ['warm-repeat','How cold should the sample bottles be kept?',['cold-chain.txt']]];
  for(const [test,query,expected] of queries){
    let t;
    try { t=await timed(()=>api('/search','POST',{query,knowledgeBaseIds:[id],topK:6})); }
    catch(error){ report.queries.push({test,query,expected,error:error.message});save();continue; }
    const hits=t.value.results.map(h=>({source:h.filename,score:h.score,scoreType:h.scoreType,methods:h.methods,
      mode:h.mode,page:h.pageStart,text:h.text.slice(0,325)}));
    report.queries.push({test,query,expected,ms:t.ms,mode:t.value.retrievalMode,degraded:t.value.degraded,
      status:t.value.evidenceStatus,candidateCount:t.value.candidateCount,elapsedMs:t.value.elapsedMs,
      timings:t.value.timings,transport:lastResponse,hits});
    save();
  }
  const table = (await api(docs)).find(item => item.filename === 'limits-table.pdf' && item.status === 'ready');
  if (table) {
    const question = queries.find(([label]) => label === 'table')[1];
    try {
      const restricted = await timed(() => api('/search','POST',{query:question,knowledgeBaseIds:[id],documentIds:[table.id],topK:6}));
      report.explicitDocument = { source: table.filename, ms: restricted.ms, status: restricted.value.evidenceStatus,
        candidateCategories: restricted.value.routing?.candidateCategories, timings: restricted.value.timings,
        hits: restricted.value.results.map(item => ({ source:item.filename,page:item.pageStart })) };
    } catch (error) {
      report.explicitDocument = { source: table.filename, error:error.message };
    }
    save();
  }
  const token=(await api('/tokens','POST',{name:'Protocol acceptance',scope:{knowledgeBaseIds:[id]}})).token;
  async function rpc(method,params,credential=token){
    const r=await fetch(origin+'/mcp',{method:'POST',headers:{authorization:'Bearer '+credential,
      'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
    return {status:r.status,body:await r.json()};
  }
  const init=await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'release-http-test',version:'1'}});
  report.mcp.protocol=init.body.result.protocolVersion;
  report.mcp.tools=(await rpc('tools/list',{})).body.result.tools.map(x=>x.name);
  const query=await rpc('tools/call',{name:'search',arguments:{query:queries[5][1]}});
  const found=query.body.result.structuredContent?.results || [];
  report.mcp.searchError=query.body.result.isError===true;
  const evidence=found.find(h=>h.pageStart && ['limits-table.pdf','scan.pdf'].includes(h.filename)) || found[0];
  if(evidence){
    const details=(await rpc('tools/call',{name:'fetch_evidence',arguments:{evidenceId:evidence.id}})).body.result;
    const recovered=details.structuredContent;
    report.mcp.evidence={source:evidence.filename,page:evidence.pageStart,read:!!recovered && !details.isError,sourceMatches:JSON.stringify(recovered).includes(evidence.filename)};
  }
  const unrelated = await rpc('tools/call',{name:'search',arguments:{query:queries[6][1]}});
  report.mcp.unrelated = { status: unrelated.body.result.structuredContent?.evidenceStatus,
    hits: unrelated.body.result.structuredContent?.results?.length, toolError: unrelated.body.result.isError === true };
  report.mcp.badTokenStatus=(await rpc('tools/list',{},randomBytes(30).toString('hex'))).status;
  const outside=await api('/knowledge-bases','POST',{name:'Outside published scope'});
  const denied=await rpc('tools/call',{name:'search',arguments:{query:'sample',knowledgeBaseIds:[outside.id]}});
  const restricted=denied.body.result?.structuredContent;
  report.mcp.outsideScope={http:denied.status,toolError:denied.body.result?.isError===true,
    returnedDocuments:restricted?.scope?.documents,returnedEvidence:restricted?.results?.length};
} finally {save();}
