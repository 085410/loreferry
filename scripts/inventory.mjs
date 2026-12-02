// Produce a reviewable list of resolved version, provenance and declared license.
import fs from 'node:fs';
const lock = JSON.parse(fs.readFileSync('package-lock.json'));
const packages = Object.entries(lock.packages)
  .filter(([p]) => p)
  .map(([path, p]) => ({
    name: path.split('node_modules/').at(-1),
    version: p.version,
    license: p.license || 'unreported',
    resolved: p.resolved,
    integrity: p.integrity,
  }));
console.log(JSON.stringify(packages, null, 2));
