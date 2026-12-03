from pathlib import Path
import json,csv,collections,re
import argparse
from reachability import applicable as classify
args=argparse.ArgumentParser(description="Summarize Grype scan results by service and installed artifact.")
args.add_argument("directory",type=Path)
args.add_argument("output",type=Path)
opts=args.parse_args()
p,out=opts.directory,opts.output
with out.open('w') as f:
 w=csv.writer(f,delimiter='\t',lineterminator='\n')
 w.writerow(('service','artifact','installed','type','advisory','aliases','severity','upstream_fix_state','fixed_versions','production_location','provider','matching_method','execution_path','uploaded_file','mitigation_or_observation','gate'))
 for sv in ['web','parser','postgres','mongo','search']:
  records=collections.defaultdict(list)
  for x in json.loads((p/(sv+'-grype.json')).read_text())['matches']:
   a,v=x['artifact'],x['vulnerability']
   records[(a['name'],a['version'],a['type'],v['id'])].append(x)
  for (name,ver,kind,ident),matches in sorted(records.items()):
   ex=matches[0];v=ex['vulnerability'];fix=v['fix'];lv=v['severity'];locations=sorted({loc['path'] for x in matches for loc in x['artifact']['locations']})
   canon={'libexpat1':'expat','libsqlite3-0':'sqlite3','libperl5.40':'perl','python3.13':'python3-13'}.get(name,name)
   path,trigger,why=classify(sv,canon,v.get('description','').lower())
   if sv=='search' and ('busybox' in name or 'wget' in name):
    why='Health request has a fixed loopback URL. No user-selected download or shell endpoint.'
   if path.startswith(('administration','inactive ','outside ','system bus absent')):gate='documented scope'
   elif lv in ('Critical','High','Unknown'):gate='review before release'
   else:gate='tracked'
   aliases=sorted({a['id'] for x in matches for a in x.get('relatedVulnerabilities',[]) if a['id']!=ident})
   w.writerow((sv,name,ver,kind,ident,','.join(aliases),lv,fix.get('state'),','.join(fix.get('versions',[])),
    ','.join(locations),v.get('namespace'),','.join(sorted({m.get('type','') for x in matches for m in x['matchDetails']})),path,trigger,why,gate))
