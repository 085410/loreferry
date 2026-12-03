# Beta.4 Linux amd64 distribution review

The source release and public distribution of binary images have separate approvals. The binaries are withheld while corresponding-source and notice reconciliation remains open. Compose continues to take MongoDB directly from its pinned upstream image. PostgreSQL and Meilisearch use the project recipes because they apply the reviewed OS fixes. Replacing them with their unpatched upstream bases would change the security baseline.

## Native GNU libraries

| Installed library | Identity evidence | Source status |
| --- | --- | --- |
| PyTorch `libgomp.so.1` | GNU Build ID `2244452c1de4759ccb52adc5352b501d4c2ee9ce`. `.text`, `.rodata`, `.eh_frame` and `.eh_frame_hdr` are byte-identical to the AlmaLinux `libgomp-8.5.0-28.el8_10.alma.1.x86_64` RPM. Whole-file hashes differ after packaging. | The binary RPM names `gcc-8.5.0-28.el8_10.alma.1.src.rpm` as its source. Local archive SHA-256 `c94dbbd2cd6d5d01a5a6822ea18f8ce34942c25a80e17b4682d547d5e652dbd0`. [Source archive](https://ftp.gwdg.de/pub/linux/almalinux-vault/8/BaseOS/Source/Packages/gcc-8.5.0-28.el8_10.alma.1.src.rpm) |
| SciPy `libgfortran-83c28eba.so.5.0.0` and `libquadmath-2284e583.so.0.0.0` | Build IDs `04dbe32dceb80654422140fb7641f732065999c8` and `c1c5f8d61f17e5579c4e85718845b74e4b94116c`. `.text` and `.rodata` match their AlmaLinux RPMs from the same GCC build. | The same exact GCC source RPM above covers this pair. Preserve the applicable GNU licenses and Runtime Library Exception text. |
| SciPy `libgfortran-040039e1-0352e75f.so.5.0.0` and `libquadmath-96973f99-934c22de.so.0.0.0` | Build IDs `5bbe74eb6855e0a2c043c0bec2f484bf3e9f14c0` and `549b4c82347785459571c79239872ad31509dcf4` match the two libraries in the verified `scipy-openblas32==0.3.31.22.0` wheel. SciPy's publishing attestation identifies its release workflow at `f2dbbd50e96f2e0b78024ef271dd072a4a0636c6`. The OpenBLAS release recipe uses a manylinux2014 x86-64 build. | The OpenBLAS wheel origin is established. The exact GNU source and packaging patches for these two older toolchain binaries still need confirmation. [SciPy release attestation](https://pypi.org/integrity/scipy/1.18.1/scipy-1.18.1-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl/provenance) · [OpenBLAS packaging](https://github.com/MacPython/openblas-libs/tree/v0.3.31.22.0) |

The Debian source bundle records 17 exact source versions selected from the runtime package inventory. The Trixie, security and updates source indexes were checked against signed InRelease metadata. Each downloaded source descriptor, upstream tarball and Debian patch archive was checked against the corresponding SHA-256 in those indexes. The two versioned Alpine BusyBox packages have separately verified source archives from P9. This evidence does not exhaust the applicable Debian or Alpine sources. [Debian source receipts](p9-final-debian-source-receipts.json) · [P9 package inventory and BusyBox receipts](p9-distribution-review.md)

The image review also records packaged copyright texts. The remaining binary gate includes the full source and notice inventory, the unmatched GNU pair, and statically linked wheel dependency provenance such as PDFium. A package-level license entry or SPDX `NOASSERTION` leaves the component-level review open.

## Beta.4 image scan and receipts

The four locally built Linux amd64 images have manifest-bound SPDX SBOMs, license inventories and packaged copyright exports. The release ledger records their hashes. Grype 0.122.1 found the same 650 distinct package-version-advisory identities across these four builds as in the prior scan using the 2026-12-02 database. The remaining Critical finding, CVE-2026-6653, is in the internal PostgreSQL service. The application SQL interface uses parameterized queries for vectors, metadata and JSON and offers no XML parsing or arbitrary SQL. The isolated parser does not ship the affected Debian library. [Exact Beta.4 receipts](p9-final-image-receipts.json) · [Prior advisory matrix](image-advisories-0.1.0-beta.3.tsv) · [Native dependency dispositions](p8-native-disposition.tsv)

The release layer scan found only previously reviewed library strings, synthetic test values and a base-image example TLS key in history. The example is absent in the four final merged filesystems, and PostgreSQL reports SSL off on its private service. The tracked source, build output and independent Git history showed no brand or credential findings. [Layer finding dispositions](layer-review-beta.2.tsv)

## Open binary security dispositions

The checked-in publication verifier still flags 21 parser and 28 PostgreSQL package records for approval. They represent nine existing advisories. The following reachability assessment applies to the default Compose installation. The binary gate keeps the raw records and still requires explicit approval against the final binary artifact.

| Advisory | Default deployment and residual review |
| --- | --- |
| [CVE-2026-102010](https://security-tracker.debian.org/tracker/CVE-2026-102010) | Debian Trixie GCC 14 is listed as vulnerable. The affected C++ policy-based priority queue operation has no identified direct application call. Scanner rows on GCC runtime packages share the same source advisory. Reassess the native parser dependencies when a compatible runtime update is available. |
| [CVE-2026-95619](https://security-tracker.debian.org/tracker/CVE-2026-95619) | The general C++ aligned allocation finding remains relevant to native runtimes. The application bounds uploads, and the non-root parser has a memory limit, private network, read-only root filesystem and no capabilities. Those measures bound exposure and do not establish all library input paths as unreachable. Trixie is still listed as vulnerable. |
| [CVE-2026-54369](https://security-tracker.debian.org/tracker/CVE-2026-54369), [CVE-2026-54370](https://security-tracker.debian.org/tracker/CVE-2026-54370) | Local ACL and symlink prerequisites. User-facing uploads are stored as files at server-assigned paths. Neither image export includes the ACL command-line tools, and the intended parser interface exposes no ACL operations. Debian records the 2.4.0 fix and pending stable handling. |
| [CVE-2026-84243](https://security-tracker.debian.org/tracker/CVE-2026-84243) | The Compose environment is supplied at service creation. The API accepts document contents without exposing an environment-setting operation or an SSH service. Validate this assessment again if localized subprocess environments become user-controlled. |
| [CVE-2026-107778](https://security-tracker.debian.org/tracker/CVE-2026-107778) | The default database connection disables GSS encryption and does not expose a Kerberos acceptor. The vulnerable Trixie package remains installed through PostgreSQL client dependencies. |
| [CVE-2026-107161](https://security-tracker.debian.org/tracker/CVE-2026-107161) | The supplied images lack the DIGEST-MD5 plugin in their exported filesystems. The default PostgreSQL connection uses database credentials on the internal network. Stable Trixie still lists the source package as vulnerable. |
| [CVE-2026-120666](https://security-tracker.debian.org/tracker/CVE-2026-120666) | The scanner reports Unknown, while the upstream description treats the specific AES-SIV call ordering as Low. The identified use of OpenSSL in these service recipes does not implement that application-level operation. |
| [CVE-2026-24882](https://security-tracker.debian.org/tracker/CVE-2026-24882) | The PostgreSQL export does not include the affected TPM daemon and the service has no TPM device or GnuPG decryption workflow. The packages share a GnuPG source advisory. |

## Reproduce the image review

Review one Linux amd64 image at a time. Resolve a tag to its immutable local image before creating the stopped export container. Use the same reference for saving the OCI image and exporting the container. Do not supply deployment environment files or mount application data.

```sh
docker image save --platform linux/amd64 -o image.tar "$reviewed_image"
container=$(docker create --network none "$reviewed_image")
docker export -o rootfs.tar "$container"
docker rm "$container"
python3 scripts/release/review-image.py image.tar --notices-from rootfs.tar --output review
```

The script requires Syft on PATH or via `--syft`. It verifies the OCI image manifest and config blobs and creates SPDX JSON, a license TSV, a packaged-notice archive and a receipt binding their checksums. Validate completed source and notice archives against the same manifest. The GHCR workflow checks both its binary approval flag and the recorded image manifests before pushing. [Syft](https://github.com/anchore/syft) · [Image workflow](../../.github/workflows/images.yml)
