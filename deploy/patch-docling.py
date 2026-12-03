from pathlib import Path

refs = {
    'cxxopts': ('CXXOPTS', 'v3.3.1', '44380e5a44706ab7347f400698c703eb2a196202'),
    'utf8.git': ('UTF8', 'v4.0.6', 'b26a5f718f4f370af1852a0d5c6ae8fa031ba7d0'),
    'qpdf_v12': ('QPDF', 'v12.4.2', '4eba95899886e851cc41d76886483b347612f2a8'),
    'lcms2': ('LCMS2', 'lcms2.19.1', '21c582a594fe5279f90c0b93437c398f93bf62b0'),
    'json': ('JSON', 'v3.12.0', '55f93686c01528224f448c19128836e7df245f72'),
    'jpeg': ('JPEG', '3.1.1', '7723f50f3f66b9da74376e6d8badb6162464212c'),
    'freetype': ('FREETYPE', 'VER-2-14-3', '0a0221a1347e2f1e07c395263540026e9a0aa7c7'),
}
for component, (name, tag, sha) in refs.items():
    path = Path(f'cmake/extlib_{component}.cmake')
    text = path.read_text()
    needle = f'set({name}_TAG {tag}'
    if text.count(needle) != 1:
        raise SystemExit(f'Missing expected dependency {name}')
    text = text.replace(needle, f'set({name}_TAG {sha}')
    if component == 'qpdf_v12':
        needle = '      UPDATE_COMMAND ""'
        if text.count(needle) != 1:
            raise SystemExit('Missing expected QPDF external build step')
        # Upstream fixes only. The test fixtures in the upstream patches
        # are deliberately excluded from the build tree.
        text = text.replace(needle, needle + '''
      PATCH_COMMAND git apply --include=libqpdf/QPDF_linearization.cc /build/qpdf-linearization.patch
            COMMAND git apply --include=libqpdf/Pl_PNGFilter.cc /build/qpdf-png.patch''')
    path.write_text(text)
