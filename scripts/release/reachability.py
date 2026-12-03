"""Operational scope used in release inventories; unresolved paths remain explicit."""

def applicable(service, name, details):
    # Only classify conditions with a deployment-specific reason. Keep all other matches under review.
    if name in {'apt','dpkg','apk-tools','gnupg2','shadow','pip','tar','coreutils','diffutils','dash','attr','acl'}:
        return ('administration', 'no documented upload route', 'Build/maintenance utilities. Product upload handlers do not spawn these commands.')
    if name in {'mesa','libx11','libglvnd'} and any(s in details for s in ('glx','x11','x server')):
        return ('inactive display interface', 'no', 'CPU-only OCR. No X11 socket, display or GPU device is mounted.')
    if 'd-bus' in details or 'dbus' in details:
        return ('system bus absent', 'no', 'No system bus socket or systemd service manager in Compose.')
    if 'xmlcatalog' in details and 'shell' in details:
        return ('administration', 'no', 'No upload handler executes the interactive xmlcatalog utility.')
    if service == 'postgres' and name in {'krb5','openldap','cyrus-sasl2'}:
        return ('inactive authentication mechanism', 'no documented upload route', 'Password-authenticated private Compose database. No LDAP or Kerberos integration configured.')
    if service == 'postgres' and name in {'libxml2','sqlite3','python3-13','python3.13','perl','libxslt','binutils'}:
        return ('outside application SQL interface', 'no documented upload route',
                'Only parameterized vector, JSON and metadata queries in services/parser/main.py. No user SQL, XML, XSLT, Perl, binutils, SQLite or PL/Python endpoint.')
    if name in {'openssl','libssl3t64','libcrypto3','openssl-provider-legacy'} and any(
        word in details for word in (' quic ', 'cms_', 's/mime', 'pkcs#12', 'pkcs12', 'cms message')):
        return ('inactive crypto protocol', 'no documented upload route',
                'No QUIC listener, CMS, S/MIME or PKCS#12 file interface. TLS is disabled for the private PostgreSQL link.')
    if service == 'parser' and name == 'sqlite3':
        return ('inactive SQLite interface', 'no documented upload route',
                'The vector service uses PostgreSQL. Its only document conversion input is PDF and exposes no SQLite database or SQL execution.')
    if service == 'parser' and name == 'ffmpeg':
        return ('inactive multimedia interface', 'no documented upload route',
                'OpenCV wheel links FFmpeg. OCR receives rasterized page pixels. No video input, capture device, FFmpeg CLI or filter graph is exposed.')
    if service == 'mongo' and name == 'js-yaml':
        return ('administration', 'no documented upload route',
                'The bundled mongosh/config utility contains this package. The application sends BSON operations, not interactive shell commands or YAML.')
    if ('mount helper' in details or 'nsenter' in details or 'x-mount.subdir' in details or
        'restricted bind mounts' in details or 'systemd-gpt-auto-generator' in details):
        return ('administration', 'no', 'No mounting, namespace-entry or boot management endpoint. Compose mounts are set outside the service.')
    if name in {'pam','libpam0g','libpam-modules','libpam-runtime'} or ('pam_namespace' in details):
        return ('inactive authentication mechanism', 'no', 'Web session accounts and private database passwords are separate from PAM. No PAM login service is exposed.')
    if name in {'perl','perl-base','perl-modules-5.40','libperl5.40'} and any(w in details for w in ('net::ftp','pod::text','archive::tar')):
        return ('inactive Perl module', 'no', 'No ingestion or database operation calls Perl FTP, POD rendering or Archive::Tar.')
    if 'infocmp' in details or ('elfutils' in details and name in {'elfutils','libelf1t64'}):
        return ('administration', 'no documented upload route', 'The upload formats exclude ELF and terminfo. No ELF analysis or terminal-description command is invoked.')
    if 'sha256crypt' in details or 'sha512crypt' in details:
        return ('inactive password hash', 'no', 'Service account authentication does not use host crypt password hashes.')
    if name == 'mesa' and 'check_xshm' in details:
        return ('inactive display interface', 'no', 'No X server or shared display socket mounted for the CPU parser.')
    if name in {'openssl','libssl3t64','libcrypto3','openssl-provider-legacy'} and service in {'mongo','postgres','parser'} and any(
        w in details for w in ('encrypted clienthello',' ech ', '[ech ', 'dane-enabled','aes-gcm-siv','aes-siv','pem_x509_info_read','ech transcript')):
        return ('inactive crypto protocol', 'no documented upload route',
                'Internal DB/parser links do not negotiate TLS. Operator-controlled certificates and SIV encryption are not upload formats.')
    if name in {'glibc','libc6','libc-bin'} and ('glob implementation' in details or 'check_dst_limits_calc_pos_1' in details):
        return ('inactive pattern interface', 'no documented upload route', 'File storage uses generated identifiers; upload and retrieval do not expose native glob or POSIX regex patterns.')
    if service == 'parser' and 'libxml2 with python bindings enabled' in details:
        return ('inactive Python binding', 'no documented upload route', 'The runtime has lxml with its own libxml2 version. The distribution libxml2 Python module is absent.')
    if service == 'parser':
        return ('native/parser dependency; operation unverified', 'requires call-path review',
                'Auth, private network, non-root read-only parser and bounded workers. These limits do not establish non-reachability.')
    if service == 'web':
        return ('application runtime; operation unverified', 'requires call-path review',
                'Upload, HTTPS provider traffic and lexical/vector clients run here. Public interface binds to loopback by default.')
    return ('private backend; operation unverified', 'indirect via indexed data',
            'Only trusted application services connect directly. User-derived text or vectors can enter the backend.')
