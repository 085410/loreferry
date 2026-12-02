"""Look up installed package names and versions in OSV for the five running Compose services."""
import json
import subprocess
import sys
import urllib.request
from collections import defaultdict
from pathlib import Path

def inside(service, *command):
    return subprocess.check_output(
        ['docker', 'compose', 'exec', '-T', service, *command], text=True
    )

def installed(service):
    release = dict(line.split('=', 1) for line in inside(service, 'cat', '/etc/os-release').splitlines() if '=' in line)
    distro, version = release['ID'].strip('"'), release['VERSION_ID'].strip('"')
    if distro == 'alpine':
        ecosystem = 'Alpine:v' + '.'.join(version.split('.')[:2])
        for block in inside(service, 'cat', '/lib/apk/db/installed').split('\n\n'):
            row = dict(line.split(':', 1) for line in block.splitlines() if ':' in line)
            if row.get('P') and row.get('V'):
                yield ecosystem, row.get('o') or row['P'], row['V']
    elif distro in ('debian', 'ubuntu'):
        ecosystem = 'Debian:' + version if distro == 'debian' else 'Ubuntu:' + version + ':LTS'
        rows = inside(service, 'dpkg-query', '-W', '-f=${source:Package}\t${source:Version}\n')
        for row in rows.splitlines():
            name, package_version = row.split('\t')
            yield ecosystem, name, package_version
    else:
        raise ValueError('Unsupported distribution: ' + distro)
    if service == 'parser':
        rows = json.loads(inside(service, 'python', '-c',
            'import json,importlib.metadata as m; print(json.dumps([(p.metadata["Name"],p.version) for p in m.distributions()]))'))
        for name, package_version in rows:
            yield 'PyPI', name, package_version

def lookup(batch):
    queries = [{'package': {'ecosystem': eco, 'name': name}, 'version': version} for eco, name, version in batch]
    results = [[] for _ in queries]
    pending = list(range(len(batch)))
    while pending:
        payload = json.dumps({'queries': [queries[index] for index in pending]}).encode()
        request = urllib.request.Request('https://api.osv.dev/v1/querybatch', payload, {'Content-Type': 'application/json'})
        with urllib.request.urlopen(request, timeout=60) as response:
            returned = json.load(response)['results']
        if len(returned) != len(pending):
            raise ValueError('Incomplete OSV response')
        more = []
        for index, row in zip(pending, returned):
            results[index].extend(v['id'] for v in row.get('vulns', []))
            if row.get('next_page_token'):
                queries[index]['page_token'] = row['next_page_token']
                more.append(index)
        pending = more
    return results

def main():
    sources = defaultdict(set)
    for service in ['web', 'parser', 'mongo', 'search', 'postgres']:
        for key in installed(service):
            sources[key].add(service)
    keys = sorted(sources)
    output = []
    for start in range(0, len(keys), 100):
        batch = keys[start:start + 100]
        for key, ids in zip(batch, lookup(batch)):
            output.append(dict(ecosystem=key[0], package=key[1], version=key[2],
                               services=sorted(sources[key]), advisories=sorted(set(ids))))
    Path(sys.argv[1]).write_text(json.dumps(output, indent=2) + '\n')

if __name__ == '__main__':
    main()
