"""Compare two OSV installed-version inventories. Keep distro bulletins separate from individual CVEs."""
import argparse
import csv
import json
import re
from collections import defaultdict
from pathlib import Path
from reachability import applicable
from cvss import CVSS2, CVSS3, CVSS4

cli = argparse.ArgumentParser(description=__doc__)
for name in ('baseline', 'candidate', 'osv', 'out'):
    cli.add_argument('--' + name, type=Path, required=True)
cli.add_argument('--debian-tracker', type=Path)
args = cli.parse_args()
tracker = json.loads(args.debian_tracker.read_text()) if args.debian_tracker else {}
records = {p.stem: json.loads(p.read_text()) for p in args.osv.glob('*.json')}
levels = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL']


def severity(items):
    answers = set()
    for rec in items:
        name = (rec.get('database_specific') or {}).get('severity', '').upper()
        answers.add('MEDIUM' if name == 'MODERATE' else name)
        for s in rec.get('severity', []):
            cls = {'CVSS_V2': CVSS2, 'CVSS_V3': CVSS3, 'CVSS_V4': CVSS4}.get(s.get('type'))
            if cls:
                answers.add(cls(s['score']).severities()[0].upper())
    return max(set(levels) & (answers | {'UNKNOWN'}), key=levels.index)


def identifier(rec):
    single = sorted(a for a in rec.get('aliases', []) if a.startswith('CVE-'))
    match = re.fullmatch(r'(?:DEBIAN|ALPINE|UBUNTU)-(CVE-[0-9-]+)', rec['id'])
    if match:
        return match[1]
    return single[0] if len(single) == 1 else rec['id']


def collect(rows):
    versions, matches = {}, defaultdict(set)
    for row in rows:
        ids = row['advisories']
        if isinstance(ids, str):
            ids = [] if ids == '—' else ids.split(',')
        services = row['services']
        for service in (services.split(',') if isinstance(services, str) else services):
            eco, name = row['ecosystem'], row['package']
            if eco == 'PyPI':
                name = re.sub(r'[-_.]+', '-', name.lower())
            key = (service.strip(), eco, name)
            versions[key] = row['version']
            for aid in ids:
                matches[key + (identifier(records[aid]),)].add(aid)
    return versions, matches


with args.baseline.open() as stream:
    previous, old = collect(csv.DictReader(stream, delimiter='\t'))
current, new = collect(json.loads(args.candidate.read_text()))
with args.out.open('w') as stream:
    writer = csv.writer(stream, delimiter='\t', lineterminator='\n')
    writer.writerow(('service','ecosystem','component','baseline_version','candidate_version','identity','baseline_osv','candidate_osv','severity','vendor_fixed_versions','production_presence','execution_path','upload_trigger','disposition','control_or_evidence','release_gate','vendor_status','vendor_urgency','vendor_note','upstream_record'))
    for key in sorted(set(old) | set(new)):
        service, eco, name, aid = key
        ids = old[key] | new[key]
        docs = [records[i] for i in sorted(ids)]
        grade = severity(docs)
        fixes = {ev['fixed'] for d in docs for a in d.get('affected', [])
                 if a['package']['ecosystem'] == eco and (re.sub(r'[-_.]+','-',a['package']['name'].lower()) if eco == 'PyPI' else a['package']['name']) == name
                 for span in a.get('ranges', []) for ev in span.get('events', []) if 'fixed' in ev}
        before, after = previous.get(key[:3], ''), current.get(key[:3], '')
        path, upload, why = applicable(service, name, ' '.join(d.get('details','').lower() for d in docs))
        if not new[key]:
            state = 'component absent' if not after else 'candidate version has no OSV match'
            path, upload = 'no affected installed version in candidate inventory', 'no affected version detected'
            why = 'Exact installed-version OSV lookup for this service and ecosystem.'
            gate = 'closed for this inventory'
        elif path.startswith(('inactive ', 'outside ')) or path in ('administration','system bus absent'):
            state, gate = 'outside shipped operation', 'documented scope'
        else:
            state = 'matched; reachability unresolved'
            gate = 'review before release' if grade in ('HIGH','CRITICAL','UNKNOWN') else 'tracked'
        vendor = tracker.get(name.replace('python3-13','python3.13'), {}).get(aid, {}).get('releases', {}).get('trixie', {}) if eco == 'Debian:13' else {}
        writer.writerow((service,eco,name,before,after,aid,','.join(sorted(old[key])),','.join(sorted(new[key])),grade,
                         ','.join(sorted(fixes)) or 'none listed',bool(after),path,upload,state,why,gate,vendor.get('status',''),vendor.get('urgency',''),vendor.get('nodsa',''),
                         'https://osv.dev/vulnerability/'+sorted(ids)[0]))
