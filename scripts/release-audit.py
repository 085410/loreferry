"""Inspect tracked paths, every reachable commit, the client build and saved OCI/Docker layers.
Use --forbidden or AUDIT_FORBIDDEN for product-specific identifiers. Values are never printed.
"""
import argparse, gzip, io, json, os, re, subprocess, sys, tarfile
from pathlib import Path
from urllib.parse import unquote

parser=argparse.ArgumentParser()
parser.add_argument('--forbidden',default=os.getenv('AUDIT_FORBIDDEN',''))
parser.add_argument('--image',action='append',default=[])
args=parser.parse_args()
patterns={
 'private-key':rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----',
 'github-token':rb'(?:gh[pousr]_[A-Za-z0-9]{32,}|github_pat_[A-Za-z0-9_]{60,})',
 'hosted-provider-key':rb'\bsk-(?:proj-)?[a-zA-Z0-9_-]{32,}',
 'cloud-access-id':rb'\b(?:AKIA|ASIA)[A-Z0-9]{16}\b',
 'jwt':rb'\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{24,}',
 'slack-token':rb'\bxox[baprs]-[0-9A-Za-z-]{25,}',
 'literal-access-token':rb'\blf_[A-Za-z0-9_-]{45,}',
}
if args.forbidden:patterns['former-identifier']=args.forbidden.encode()
if Path('.env').is_file():
 for row in Path('.env').read_text().splitlines():
  key,_,value=row.partition('=')
  if key in ('MONGO_PASSWORD','POSTGRES_PASSWORD','MEILI_KEY','INTERNAL_TOKEN','ENCRYPTION_KEY') and len(value)>=24:
   patterns['deployment-'+key.lower()]=re.escape(value.encode())
checks={k:re.compile(v,re.I if k=='former-identifier' else 0) for k,v in patterns.items()}
found=set()
def inspect(name,data):
 for kind,expr in checks.items():
  if expr.search(data):found.add((name,kind))
def chunks(name,stream):
 previous=b''
 while block:=stream.read(1024*1024):
  inspect(name,previous+block);previous=block[-256:]
def git(*args):return subprocess.check_output(['git',*args])
def files():return [s.decode() for s in git('ls-files','-z').split(b'\0') if s]
seen=set()
def object_scan(oid,name):
 if oid not in seen:
  seen.add(oid);inspect(name,git('cat-file','blob',oid))
tracked=files()
for name in tracked:
 inspect(name,name.encode());inspect(name,Path(name).read_bytes())
 if name.endswith('.md'):
  for target in re.findall(r'\]\(([^()\s]+)\)|(?:href|src)="([^"]+)"',Path(name).read_text()):
   link=unquote(next(x for x in target if x)).split('#')[0]
   if link and not re.match(r'^\w+:|^//',link) and not (Path(name).parent/link).exists():found.add((name,'missing-link '+link))
for rev in git('rev-list','--all').splitlines():
 inspect('commit '+rev.decode()[:9],git('show','-s','--format=%an <%ae> %cn <%ce>%n%B',rev))
 for entry in git('ls-tree','-rz',rev).split(b'\0'):
  if not entry:continue
  meta,name=entry.split(b'\t',1);inspect('history-path',name);object_scan(meta.split()[2],'history '+name.decode())
for tag in git('tag','--list').splitlines():
 inspect('tag name',tag)
 if git('cat-file','-t',tag).strip()==b'tag':
  inspect('tag '+tag.decode(),git('cat-file','-p',tag))
for f in Path('dist').rglob('*'):
 if f.is_file():chunks(str(f),f.open('rb'))
image_count=0
for image in args.image:
 # docker save may use OCI blobs. manifest.json provides the ordered layers and config.
 with tarfile.open(image,'r') as archive:
  manifest=json.load(archive.extractfile('manifest.json'))
  for item in manifest:
   image_count+=1
   inspect('image config',archive.extractfile(item['Config']).read())
   for layer in item['Layers']:
    with tarfile.open(fileobj=archive.extractfile(layer),mode='r|*') as entries:
     for member in entries:
      name=member.name;inspect('image path '+name,name.encode())
      if member.isfile():chunks('image '+name,entries.extractfile(member))
print(json.dumps({'tracked':len(tracked),'commits':len(git('rev-list','--all').splitlines()),'historicalBlobs':len(seen),'images':image_count,'findings':sorted(found)},indent=2))
sys.exit(bool(found))
