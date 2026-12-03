#!/usr/bin/env python3
"""Bind a Linux amd64 OCI archive, its SBOM and its license inventory to a manifest."""
import argparse
import csv
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import tarfile


def json_member(image, name):
    member = image.extractfile(name)
    if member is None:
        raise ValueError(f"Missing OCI member {name}")
    return json.load(member)


def descriptor_blob(image, descriptor):
    digest = descriptor["digest"]
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
        raise ValueError(f"Unsupported digest {digest}")
    member = image.extractfile("blobs/sha256/" + digest.split(":")[1])
    if member is None:
        raise ValueError(f"Missing OCI blob {digest}")
    data = member.read()
    if len(data) != descriptor["size"] or hashlib.sha256(data).hexdigest() != digest.split(":")[1]:
        raise ValueError(f"Invalid OCI blob {digest}")
    return json.loads(data)


def platform_manifest(image, descriptors):
    matches = set()
    for descriptor in descriptors:
        platform = descriptor.get("platform", {})
        if platform and (platform.get("os"), platform.get("architecture")) != ("linux", "amd64"):
            continue
        data = descriptor_blob(image, descriptor)
        if "manifests" in data:
            matches.update(platform_manifest(image, data["manifests"]))
        elif "config" in data and "layers" in data:
            config = descriptor_blob(image, data["config"])
            if (config.get("os"), config.get("architecture")) == ("linux", "amd64"):
                matches.add(descriptor["digest"])
    return matches


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def collect_notices(rootfs, output):
    """Collect packaged legal texts and note links without following them."""
    records = []
    archive = output / "notices.tar.gz"
    with tarfile.open(rootfs, "r|*") as source, tarfile.open(archive, "w:gz") as notices:
        for entry in source:
            path = PurePosixPath(entry.name)
            if path.is_absolute() or ".." in path.parts:
                continue
            name = path.name.lower()
            legal = re.fullmatch(r"(?:license[sd]?|licence|copying|copyright|notice|third[-_ ]party[-_ ]notices)(?:[.\-_].*)?", name)
            packaged = str(path).startswith(("usr/share/licenses/", "usr/share/common-licenses/")) or (
                "licenses" in path.parts and any(part.endswith(".dist-info") for part in path.parts)
            )
            if not (legal or packaged):
                continue
            if entry.isfile():
                dest = tarfile.TarInfo(str(path))
                dest.mode = 0o644
                dest.size = entry.size
                notices.addfile(dest, source.extractfile(entry))
                records.append((str(path), "file", ""))
            elif entry.issym() or entry.islnk():
                records.append((str(path), "link", entry.linkname))
    inventory = output / "notices.tsv"
    with inventory.open("w", newline="") as stream:
        writer = csv.writer(stream, delimiter="\t")
        writer.writerow(("path", "type", "target"))
        writer.writerows(sorted(records))
    return {
        "rootfsSHA256": file_digest(rootfs), "noticeArchiveSHA256": file_digest(archive),
        "noticeInventorySHA256": file_digest(inventory), "noticeEntries": len(records),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--output", type=Path, help="Write SPDX JSON, TSV license inventory and a JSON receipt here.")
    parser.add_argument("--syft", default="syft")
    parser.add_argument("--notices-from", type=Path, help="Runtime filesystem export from the Docker image being reviewed.")
    parser.add_argument("--expect", help="Require this already-reviewed platform manifest digest.")
    args = parser.parse_args()
    with tarfile.open(args.archive) as image:
        matches = platform_manifest(image, json_member(image, "index.json")["manifests"])
    if len(matches) != 1:
        raise SystemExit("Save exactly one Linux amd64 image before reviewing it.")
    manifest = matches.pop()
    if args.expect and manifest != args.expect:
        raise SystemExit(f"Manifest {manifest} does not match the approved digest {args.expect}")
    if not args.output:
        print(manifest)
        return

    args.output.mkdir()
    spdx = args.output / "image.spdx.json"
    licenses = args.output / "licenses.tsv"
    version = subprocess.check_output([args.syft, "version"], text=True)
    subprocess.run([args.syft, "scan", f"oci-archive:{args.archive.resolve()}",
                    "-o", f"spdx-json={spdx}"], check=True)
    document = json.loads(spdx.read_text())
    packages = document["packages"]
    if not document.get("spdxVersion", "").startswith("SPDX-2.") or not packages:
        raise ValueError("The image must produce a nonempty SPDX 2.x inventory")
    with licenses.open("w", newline="") as stream:
        writer = csv.writer(stream, delimiter="\t")
        writer.writerow(("package", "version", "license_declared", "license_concluded", "SPDXID"))
        for package in sorted(packages, key=lambda p: (p["name"], p.get("versionInfo", ""))):
            writer.writerow((package["name"], package.get("versionInfo", ""),
                             package.get("licenseDeclared", "NOASSERTION"),
                             package.get("licenseConcluded", "NOASSERTION"), package["SPDXID"]))
    receipt = {
        "platform": "linux/amd64", "manifestDigest": manifest, "archiveSHA256": file_digest(args.archive),
        "spdxSHA256": file_digest(spdx), "licenseInventorySHA256": file_digest(licenses),
        "packages": len(packages), "tool": version.strip(),
    }
    if args.notices_from:
        receipt.update(collect_notices(args.notices_from, args.output))
    (args.output / "receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")


if __name__ == "__main__":
    main()
