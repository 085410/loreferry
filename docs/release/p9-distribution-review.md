# P9 binary distribution review

Status: **withheld**. This review covers the Linux amd64 images exercised in the P9 local registry and the public Beta.3 source. It records the exact candidates, what their package manifests actually contain, and the remaining binary release decisions.

Source and build recipes correspond to [Beta.3 source](https://github.com/085410/loreferry/tree/397848505e0260874b0685263c14d066d1d65c4d). The digests below are **local candidate platform manifest digests**. They are available as reproducible build evidence. They are not GHCR references. The P9 installer and model downloader changes do not rebuild these images.

| Runtime | SHA-256 manifest digest | Distribution |
| --- | --- | --- |
| Web | `48a5c28132e746295c89d61b98738ea2e5e141da08a71f5838a3a5a5531c0e08` | LoreFerry candidate |
| Parser | `85f89dc7fb4a3e5cb52b7c5b777b8bfb4d776b8a5cfa355e7f1a2907fe282884` | LoreFerry candidate |
| PostgreSQL | `5143fc608ea5ce1b6cf424f44efd008e39cb0d78d65ca6f5d84a98210ee94c6e` | LoreFerry candidate with Debian security updates |
| Search | `9940e0d9308d449cd879b15a1777cbb0153dc7fa321477f1d2068890b7844b5e` | LoreFerry candidate with Alpine security updates |
| MongoDB | `9441accde1ef1963cd2c03f8b375d0e68fd0eec1ee087fb5735a4a688023e4f4` | Direct pull of the pinned Docker Official Image. No LoreFerry republication. |

The [distribution package inventory](p9-os-package-sources.tsv) records 421 installed package occurrences across the five images, including package/source versions and upstream lookup references. The [Python native inventory](p9-native-wheel-inventory.json) records 26 wheel distributions with 254 native files, SHA-256 hashes, metadata and notice paths. A metadata license describes the package. Each bundled binary or static library can have additional terms. A source lookup link is a locator, and the final release must establish the exact source and rights for each applicable component.

| Item | Inspected evidence and distribution implications |
| --- | --- |
| Debian in web, parser and PostgreSQL | Use source package and version from dpkg, not the installed binary package name alone. Retain package copyright files, preserve license texts, and pair applicable reciprocal parts with verified source, Debian patches and build instructions. Includes glibc and GNU runtime or utility packages. |
| Alpine in search | The image contains BusyBox, musl, OpenSSL, zlib and other Alpine packages. BusyBox GPL obligations apply to the shipped binary. The version and aports commit identify the packaging recipe and patches. The local evidence includes the upstream source tarball and all SHA-512 listed inputs for BusyBox 1.37.0-r21 (search) and 1.37.0-r32 (web), with their exact Alpine APKBUILD files. Those subsets are staged as SHA-256-checked source archives. The remainder of the Alpine image still needs reconciliation. Preserve permissive notices for applicable packages. |
| OpenCV | 5.1.0.95 wrapper, 5.1.0 core. One audited `cv2` owner, GUI and video APIs omitted. The pinned source build explicitly disables Qt, FFmpeg and GStreamer, uses system libjpeg/libpng, and retains four wheel notice files. Preserve wrapper/core and used third-party notices, source identity and the packaging modification. [Build recipe](../../deploy/Dockerfile.parser) |
| Docling-Parse and QPDF | Docling-Parse 7.28.0 embeds QPDF 12.4.2 with both upstream security backports applied. Record the sdist, embedded QPDF source commit, notices, both patches and the build recipe. QPDF uses Apache-2.0 and has an upstream NOTICE. [QPDF license](https://github.com/qpdf/qpdf/blob/v12.4.2/LICENSE.txt) |
| PDFium | pypdfium2 5.13.0 includes PDFium 153.0.7999.0 and 19 notice files. Preserve them. Reconcile the exact PDFium/Chromium build and statically linked dependency revisions against the native binary and notice bundle. [Wrapper source and license](https://github.com/pypdfium2-team/pypdfium2/tree/5.13.0) |
| Pillow | 13.0.0, MIT-CMU wrapper. The wheel includes distinct copies of AVIF, libjpeg, OpenJPEG 2.5.4, libtiff and libxcb, among others. Review each matching source build and its license, and consolidate notices. OpenJPEG in this wheel is independent of OpenCV's settings. |
| PyTorch / TorchVision | Exact CPU wheels 2.14.0+cpu and 0.29.0+cpu. The recorded wheel notices cover many subcomponents. `torch/lib/libgomp.so.1` needs exact GCC runtime provenance and identification of the applicable GNU Runtime Library Exception as well as obligations for the library itself. TorchVision has a separate bundled libjpeg. |
| SciPy / NumPy | SciPy 1.18.1 ships separately named libgfortran and libquadmath files. Identify the GCC toolchain source/revision for those specific binaries and retain applicable notices and corresponding source. A top-level wheel license alone cannot establish their terms. |
| ONNX Runtime | 1.29.0, three native runtime files and two notice files captured. Preserve the MIT license and third-party notices and reconcile statically linked components. OCR artifacts are fetched separately from the [pinned model manifest](../../deploy/models.lock.json). |
| PostgreSQL and pgvector | Verified PostgreSQL 15.20 and pgvector 0.8.7. Preserve their permissive PostgreSQL licenses. The patched image also carries distro packages with independent obligations. Importing the unpatched upstream image would change the tested security baseline. [Build recipe](../../deploy/Dockerfile.postgres) |
| Meilisearch | Verified 1.35.1. The versioned upstream workflow builds `getmeili/meilisearch` as Community Edition without the enterprise feature, and separately builds the Enterprise Edition. Preserve Community Edition and module notices plus the Alpine obligations introduced by republication. [Exact upstream build workflow](https://github.com/meilisearch/meilisearch/blob/v1.35.1/.github/workflows/publish-docker-images.yml) · [Build recipe](../../deploy/Dockerfile.search) |

## Staged BusyBox source archive receipts

The archives live in the private release evidence directory. They each contain the versioned APKBUILD and the checksum-verified upstream source and packaging inputs, including configuration and patches.

| Alpine release | Aports revision | Verified inputs | Source archive SHA-256 |
| --- | --- | --- | --- |
| 1.37.0-r21 | `25f5fb6a37f4d6e90ed7605f669d419effd6eff2` | 73 | `e3d9839e4dc6dc45e8f304f1d0c4aceb2b360cc8bad3648fa60a921f666c1723` |
| 1.37.0-r32 | `b52cea3aa8201f39769a614bd1a3d422eafc8a1c` | 76 | `c0fd7703905e9a61ee9a215ebf19ffe5e4cab783af24c4135ec2319c39760738` |

## Binary gate

Package names, versions and notice paths have been identified. The release still needs a digest-bound, accessible set of corresponding source and build instructions for applicable Debian and Alpine packages and GNU libraries bundled by wheels. In particular, the PyTorch libgomp and SciPy libgfortran/libquadmath exact source mappings have not been closed. The final manifest also needs the matching aggregate notices and reconciliation of statically linked PDFium and other wheel components. Do not move licenses from optional components onto unrelated LoreFerry source.

Before publishing, verify both the license evidence and security dispositions against the exact final registry manifests. If later builds change any digest, re-run the native inventory and surface the changes for review. The existing release workflow requires an approved binary receipt. Anonymous pull, package digests on GHCR and install directly from GHCR remain pending. The [Beta.3 source disposition](security-0.1.0-beta.3.json) and source installation remain valid for that release.

## Security rescan

Grype 0.122.1, advisory database built 2026-12-02, scanned the local images by the references above. The scan produced 789 matches and 782 unique image/package/version/advisory keys. All 782 were already present in the [Beta.3 disposition matrix](image-advisories-0.1.0-beta.3.tsv). This is a recheck against the same database generation, not coverage of later advisories. Counts include matches with documented applicability limits and duplicates. The parser had 90 high and no critical matches. The single critical match was Debian libxml2 CVE-2026-6653 in PostgreSQL. The default LoreFerry interface uses parameterized SQL for vectors, JSON and metadata and exposes no XML parsing or user SQL. The parser does not ship the affected Debian libxml2 package; its distinct lxml copy remains identified. See the [specific native dispositions](p8-native-disposition.tsv) for the upload path and mitigations. Revisit the PostgreSQL finding if SQL or XML operations are added or the database is directly exposed.

ELF inspection narrowed PyTorch `libgomp.so.1` to a binary built with GCC 8.5.0 (20210514). Build ID `2244452c1de4759ccb52adc5352b501d4c2ee9ce`. This does not determine the downstream source package or patches. SciPy carries two distinct libgfortran builds with IDs `5bbe74eb6855e0a2c043c0bec2f484bf3e9f14c0` and `04dbe32dceb80654422140fb7641f732065999c8`, and two libquadmath builds with IDs `c1c5f8d61f17e5579c4e85718845b74e4b94116c` and `549b4c82347785459571c79239872ad31509dcf4`. A compiler family or common SONAME is insufficient to select matching source for the bundled binaries. The exact wheel hashes and ELF hashes in the inventories allow upstream maintainers to identify the builds.
