"""Stop publication when a release-built image introduces an unreviewed high-severity match."""
import argparse
import csv
import json
from pathlib import Path

cli = argparse.ArgumentParser(description=__doc__)
cli.add_argument("service")
cli.add_argument("matrix", type=Path)
cli.add_argument("scan", type=Path)
args = cli.parse_args()
with args.matrix.open() as stream:
    accepted = {(r["artifact"], r["installed"], r["advisory"], r["severity"].lower())
                for r in csv.DictReader(stream, delimiter="\t")
                if r["service"] == args.service and r["gate"] != "review before release"}
matches = json.loads(args.scan.read_text())["matches"]
unreviewed = set()
for item in matches:
    advisory, artifact = item["vulnerability"], item["artifact"]
    level = advisory["severity"].lower()
    key = artifact["name"], artifact["version"], advisory["id"], level
    if level in {"critical", "high", "unknown"} and key not in accepted:
        unreviewed.add(key)
if unreviewed:
    raise SystemExit(f"{args.service} has {len(unreviewed)} unapproved findings in the image built for release")
