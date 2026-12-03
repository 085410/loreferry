"""Fetch the CPU parser's pinned, publicly licensed inputs and verify each before use."""
import argparse
import concurrent.futures
import hashlib
import json
import os
from pathlib import Path
import tempfile
from urllib.request import urlopen


def checksum(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        while block := source.read(1024 * 1024):
            digest.update(block)
    return digest.hexdigest()


def prepare(root, entry):
    target = (root / entry["path"]).resolve()
    if root not in target.parents or not entry["url"].startswith("https://"):
        raise ValueError("Invalid artifact path or URL")
    if target.is_file() and target.stat().st_size == entry["size"] and checksum(target) == entry["sha256"]:
        return target.name + " verified"
    target.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    size = 0
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as output:
        staging = Path(output.name)
        try:
            with urlopen(entry["url"], timeout=120) as response:
                if not response.geturl().startswith("https://"):
                    raise ValueError("Insecure model redirect")
                while block := response.read(1024 * 1024):
                    size += len(block)
                    if size > entry["size"]:
                        raise ValueError("Model exceeds locked size")
                    digest.update(block)
                    output.write(block)
            if size != entry["size"] or digest.hexdigest() != entry["sha256"]:
                raise ValueError("Model checksum mismatch for " + target.name)
            output.flush()
            os.fsync(output.fileno())
            staging.chmod(0o644)
            staging.replace(target)
        finally:
            staging.unlink(missing_ok=True)
    return target.name + " downloaded and verified"


def main():
    project = Path(__file__).resolve().parents[1]
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--directory", type=Path, default=project / "models" / "docling-artifacts")
    cli.add_argument("--manifest", type=Path, default=project / "deploy" / "models.lock.json")
    args = cli.parse_args()
    root = args.directory.resolve()
    entries = json.loads(args.manifest.read_text())["artifacts"]
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as workers:
        for result in workers.map(lambda item: prepare(root, item), entries):
            print(result, flush=True)


if __name__ == "__main__":
    main()
