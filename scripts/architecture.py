"""Generate README diagrams and Mermaid sources from the same small graphs."""
from pathlib import Path
from html import escape
from itertools import pairwise
root=Path(__file__).resolve().parents[1]/'docs/assets/architecture'
# Each successive row is one stage. Edges always refer to real data/control flow.
graphs={
'system-architecture':('System architecture','Account-scoped access from browser or agent',[
 [('web','React workspace','Documents, retrieval, previews'),('agent','External MCP client','Scoped bearer token')],
 [('api','Express API','Cookie session or token'),('mcp','MCP · Streamable HTTP','Stateless, read-only tools')],
 [('manage','Account & library','Ownership, scope, revisions'),('jobs','Ingestion scheduler','MongoDB leases and retries'),('engine','Retrieval & evidence','Scope filtering, RRF, signed IDs')],
 [('db','MongoDB + files','Metadata, originals, manifests'),('parse','Python service','Docling, RapidOCR, pgvector I/O'),('model','BYOK model service','Chat routing and embeddings')],
 [('vec','PostgreSQL / pgvector','Scoped cosine distance'),('lex','Meilisearch','Navigation and keyword indexes')]],
 [('web','api'),('agent','mcp'),('api','manage'),('api','jobs'),('api','engine'),('mcp','engine'),('manage','db'),('jobs','db'),('jobs','parse'),('jobs','model'),('engine','db'),('engine','model'),('engine','parse'),('parse','vec'),('jobs','lex'),('engine','lex')]),
'rag-pipeline':('Retrieval pipeline','From uploaded documents to ranked passages',[
 [('file','Source documents','PDF, DOCX, Markdown, text')],
 [('parse','Parse & normalize','Blocks, headings, tables, source pages')],
 [('chunks','Structure-aware chunks','Keep source text and row context')],
 [('word','Keyword indexing','Document and chunk indexes'),('embed','Embedding model','Vectors grouped by model fingerprint')],
 [('lex','Lexical retrieval','Authorized documents and revisions'),('q','Scope & category routing','Account + token + user selection'),('vec','Cosine retrieval','pgvector with revision filter')],
 [('fuse','Reciprocal rank fusion','Combine lexical and semantic ranks')],
 [('ev','Evidence selection','Expand sections and tables within budget')]],
 [('file','parse'),('parse','chunks'),('chunks','word'),('chunks','embed'),('word','lex'),('embed','vec'),('q','lex'),('q','vec'),('lex','fuse'),('vec','fuse'),('fuse','ev')]),
'ocr-pipeline':('PDF and OCR processing','The native fast path is selected at document level',[
 [('input','PDF upload','Size, type and page limits')],
 [('quality','PDF.js quality assessment','Inspect text, geometry, tables and image coverage')],
 [('native','Simple native document','Extract text and physical pages'),('complex','Complex or scanned document','Bounded, reusable Docling worker')],
 [('fast','Native text blocks','Keep reliable source boxes'),('ocr','Selective RapidOCR','Retain native text where available'),('table','Layout + TableFormer','Recover reading order and rows')],
 [('merge','Canonical document','Text, sections, tables and available page provenance')],
 [('save','Revision publication','Publish after both indexes complete')]],
 [('input','quality'),('quality','native'),('quality','complex'),('native','fast'),('complex','ocr'),('complex','table'),('fast','merge'),('ocr','merge'),('table','merge'),('merge','save')]),
'mcp-architecture':('MCP knowledge access','One library can serve several independently scoped tokens',[
 [('client','MCP client','Initialize via Streamable HTTP POST')],
 [('gate','Bearer authentication','Resolve owner, token status and allowed scope')],
 [('discover','tools/list','Discover three read-only tools'),('call','tools/call','Validate tool arguments')],
 [('sources','list_sources','Authorized file names and revisions'),('search','search','Scope intersection before retrieval'),('fetch','fetch_evidence','Verify signed ID and current scope')],
 [('reply','Tool response','Source metadata or evidence for the external agent')]],
 [('client','gate'),('gate','discover'),('gate','call'),('call','sources'),('call','search'),('call','fetch'),('sources','reply'),('search','reply'),('fetch','reply')]),
'evidence-tracking':('Evidence tracking','The same document revision connects each result to its source',[
 [('hit','Retrieval hit','Scoped document ID and current revision')],
 [('manifest','Canonical manifest','Resolve chunk, section or table')],
 [('result','Signed evidence ID','Bind source identity to the account')],
 [('agent','Agent evidence read','Revalidate token scope and revision'),('ui','Browser source preview','Revalidate session, owner and revision')],
 [('text','Original passage','Filename, source text and available headings'),('pdf','PDF page rendering','Physical page and reliable geometry when available')]],
 [('hit','manifest'),('manifest','result'),('result','agent'),('result','ui'),('agent','text'),('ui','text'),('ui','pdf')])}
for name,(title,desc,rows,edges) in graphs.items():
 width=1020; height=124+len(rows)*103
 loc={};nodes=[];source=['flowchart TB'];links=[]
 for ri,row in enumerate(rows):
  for n,(key,label,detail) in enumerate(row):
   x=int(width*(n+1)/(len(row)+1)); y=110+ri*103; loc[key]=(x,y)
   nodes.append((key,x,y,label,detail));source.append(f'  {key}["{label}<br/>{escape(detail)}"]')
 for a,b in edges:
  x,y=loc[a];xx,yy=loc[b];source.append(f'  {a} --> {b}')
  if y==yy:
   sign=1 if xx>x else -1;d=f'M{x+sign*114} {y+26} H{xx-sign*116}'
  elif yy-y>110:
   # Long storage edges use the outside lanes to bypass the intermediate row.
   lane=25 if a=='jobs' else width-25
   d=f'M{x} {y+54} V{y+68} H{lane} V{yy-19} H{xx} V{yy-2}'
  else:
   mid=(y+54+yy)//2;d=f'M{x} {y+54} C{x} {mid+5} {xx} {mid-5} {xx} {yy-2}'
  links.append(f'<path d="{d}" fill="none" stroke="#71958e" stroke-width="1.8" marker-end="url(#arrow)"/>')
 svg=[f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" role="img"><title>{title}</title><desc>{escape(desc)}</desc><defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L8 4L0 8Z" fill="#71958e"/></marker></defs><rect width="100%" height="100%" rx="10" fill="#f8fafc"/><g font-family="DejaVu Sans,sans-serif"><rect x="32" y="28" width="4" height="43" fill="#0d9488"/><text x="51" y="45" font-size="22" font-weight="700" fill="#0f172a">{title}</text><text x="51" y="66" font-size="13" fill="#64748b">{escape(desc)}</text>',*links]
 for key,x,y,label,detail in nodes:
  wide=len(rows[(y-110)//103])==1; w=380 if wide else 228
  # Wrap subtitles to available width without relying on SVG foreignObject.
  import textwrap
  lines=textwrap.wrap(detail,55 if wide else 32)
  svg.extend([f'<rect x="{x-w//2}" y="{y}" width="{w}" height="54" rx="5" fill="white" stroke="#b7d6cf"/>',f'<text x="{x}" y="{y+19}" text-anchor="middle" font-size="14" font-weight="600" fill="#0a635b">{escape(label)}</text>'])
  for i,line in enumerate(lines):svg.append(f'<text x="{x}" y="{y+36+i*12}" text-anchor="middle" font-size="11" fill="#475569">{escape(line)}</text>')
 svg.append('</g></svg>');(root/(name+'.svg')).write_text('\n'.join(svg)+'\n');(root/(name+'.mmd')).write_text('\n'.join(source)+'\n')
