#!/bin/sh
# mothlight installer — downloads the single-file bundle from GitHub and puts it on this machine.
#
# Usage:
#   sh scripts/install.sh
#     Installs /usr/local/bin/mothlight when that directory is writable (for example as root);
#     otherwise installs ./mothlight.js in the current directory.
#
#   DEST=/opt/mothlight sh scripts/install.sh
#     Installs /opt/mothlight/mothlight.js (creates the directory if needed). This is the
#     layout expected by packaging/mothlight.service.
#
#   VERSION=v0.1.0 sh scripts/install.sh
#     Downloads mothlight.js from that tag or branch (default: main). VERSION may contain only
#     letters, digits, '.', '_' and '-' (no slashes or '..').
#
#   SHA256=<64 hex digits> sh scripts/install.sh
#     Optional integrity pin: the downloaded mothlight.js must match this SHA-256 before it is
#     run or installed. Take it from a trusted checkout or release notes
#     (sha256sum mothlight.js). Without SHA256 the script trusts the GitHub URL it downloads from.
#
#   curl -fsSLo install.sh https://raw.githubusercontent.com/k1yr5/mothlight/main/scripts/install.sh
#   less install.sh && sh install.sh
#     Save the script, read it, then run it. Do not pipe it straight from curl into sh: save it
#     first so you can inspect what runs on your machine.
#
# The script downloads exactly one file,
#   https://raw.githubusercontent.com/k1yr5/mothlight/<VERSION>/mothlight.js
# checks that Node.js 22.5 or newer is available, verifies the bundle (including SHA256 when
# given), marks it executable and prints the next steps.

set -eu

REPO="k1yr5/mothlight"
VERSION="${VERSION:-main}"
SHA256="${SHA256:-}"

say() {
	printf '%s\n' "$*"
}

fail() {
	printf 'install.sh: %s\n' "$*" >&2
	exit 1
}

# Print the SHA-256 of a file with whichever standard tool this machine has.
sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum <"$1" | awk '{print $1}'
	elif command -v shasum >/dev/null 2>&1; then
		shasum -a 256 <"$1" | awk '{print $1}'
	elif command -v openssl >/dev/null 2>&1; then
		openssl dgst -sha256 <"$1" | awk '{print $NF}'
	else
		return 1
	fi
}

# ---------- 0. Validate inputs ----------
# VERSION becomes one path segment of the download URL: keep it to a plain tag or branch name.
case "$VERSION" in
	'' | . | .. | *[!A-Za-z0-9._-]*)
		fail "VERSION must be a tag or branch name made of letters, digits, '.', '_' or '-' (got '$VERSION')."
		;;
esac

# Optional SHA-256 pin: normalize to lowercase and check the format before downloading anything.
expected_sha=""
if [ -n "$SHA256" ]; then
	expected_sha="$(printf '%s' "$SHA256" | tr 'A-F' 'a-f')"
	case "$expected_sha" in
		*[!0-9a-f]*)
			fail "SHA256 must be 64 hexadecimal characters (got '$SHA256')."
			;;
	esac
	if [ "${#expected_sha}" -ne 64 ]; then
		fail "SHA256 must be 64 hexadecimal characters (got ${#expected_sha} characters)."
	fi
fi

# ---------- 1. Node.js 22.5 or newer ----------
command -v node >/dev/null 2>&1 || fail "Node.js 22.5 or newer is required, but 'node' was not found in PATH."

node_version="$(node -v 2>/dev/null || true)"
node_version="${node_version#v}"
case "$node_version" in
	'' | *[!0-9.]*)
		fail "could not read the Node.js version from 'node -v' (got 'v$node_version')."
		;;
esac
case "$node_version" in
	*.*) ;;
	*) fail "could not read the Node.js version from 'node -v' (got 'v$node_version')." ;;
esac
node_major="${node_version%%.*}"
node_rest="${node_version#*.}"
node_minor="${node_rest%%.*}"
if [ -z "$node_major" ] || [ -z "$node_minor" ]; then
	fail "could not read the Node.js version from 'node -v' (got 'v$node_version')."
fi
if [ "$node_major" -lt 22 ]; then
	fail "Node.js 22.5 or newer is required, found v$node_version."
fi
if [ "$node_major" -eq 22 ] && [ "$node_minor" -lt 5 ]; then
	fail "Node.js 22.5 or newer is required, found v$node_version."
fi

# ---------- 2. Where to install ----------
if [ -n "${DEST:-}" ]; then
	install_dir="${DEST%/}"
	[ -n "$install_dir" ] || install_dir="/"
	if [ "$install_dir" = "/" ]; then
		target="/mothlight.js"
	else
		target="$install_dir/mothlight.js"
	fi
	mkdir -p "$install_dir" 2>/dev/null || fail "cannot create directory '$install_dir'."
	target_dir="$install_dir"
else
	if [ -d /usr/local/bin ] && [ -w /usr/local/bin ]; then
		target="/usr/local/bin/mothlight"
	else
		target="./mothlight.js"
	fi
	target_dir="$(dirname "$target")"
fi
[ -w "$target_dir" ] || fail "directory '$target_dir' is not writable; pass DEST=<writable dir> or run with the needed permissions."

# ---------- 3. Download mothlight.js ----------
url="https://raw.githubusercontent.com/$REPO/$VERSION/mothlight.js"
tmp="${target}.tmp.$$"
cleanup() {
	rm -f "$tmp"
}
trap cleanup EXIT
trap 'cleanup; exit 129' HUP
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

say "Downloading $url"
if command -v curl >/dev/null 2>&1; then
	curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "$url" -o "$tmp" || fail "download failed: $url"
elif command -v wget >/dev/null 2>&1; then
	wget -q "$url" -O "$tmp" || fail "download failed: $url"
else
	fail "curl or wget is required to download mothlight.js."
fi

# Nothing is inspected, run or installed before the pinned checksum (if any) matches.
[ -s "$tmp" ] || fail "the downloaded file is empty."
if [ -n "$expected_sha" ]; then
	actual_sha="$(sha256_of "$tmp")" || fail "SHA256 was given, but sha256sum, shasum and openssl are all unavailable."
	actual_sha="$(printf '%s' "$actual_sha" | tr 'A-F' 'a-f')"
	if [ "$actual_sha" != "$expected_sha" ]; then
		fail "checksum mismatch for $url (expected $expected_sha, got ${actual_sha:-nothing})."
	fi
	say "SHA-256 verified: $actual_sha"
fi

# Make sure we received the bundle and not an error page.
first_line="$(head -n 1 "$tmp" 2>/dev/null || true)"
case "$first_line" in
	'#!'*) ;;
	*) fail "the downloaded file is not a mothlight bundle (unexpected first line)." ;;
esac
grep -q 'mothlight' "$tmp" 2>/dev/null || fail "the downloaded file does not look like mothlight."
reported="$(node "$tmp" --version 2>/dev/null || true)"
case "$reported" in
	'mothlight '*) ;;
	*) fail "the downloaded bundle did not run under Node.js v$node_version (got '${reported:-no version output}')." ;;
esac

# Record the checksum of what we are about to install (before the temporary name goes away) so
# the operator can pin the same bytes on other machines. Best effort: never fail without a tool.
bundle_sha="$(sha256_of "$tmp" 2>/dev/null || true)"

# ---------- 4. Install ----------
chmod 755 "$tmp" || fail "could not make '$tmp' executable."
mv -f "$tmp" "$target" || fail "could not move mothlight.js to '$target'."
trap - EXIT HUP INT TERM

# ---------- 5. Next steps ----------
say ""
bundle_version="${reported#mothlight }"
say "Installed mothlight $bundle_version ($VERSION) to $target"
say "Node.js v$node_version detected."
if [ -n "$bundle_sha" ]; then
	say "SHA-256: $bundle_sha"
fi
say ""
say "Next steps:"
say "  $target --demo"
say "    then open http://127.0.0.1:4280 in a browser (simulated host kestrel-vps, no real system calls)"
say "  $target --help"
say "    all flags: --port, --host, --token, --logs, --db, --interval, --json"
if [ "$target" = "/usr/local/bin/mothlight" ]; then
	say "  mothlight --logs /var/log/nginx/error.log --db /srv/app/data/shop.sqlite"
else
	say "  $target --logs /var/log/nginx/error.log --db /srv/app/data/shop.sqlite"
fi
say ""
if [ -n "$bundle_sha" ] && [ -z "$expected_sha" ]; then
	# VERSION=main moves; only suggest reusing it when it names a tag, otherwise point at one.
	pin_version="<tag>"
	case "$VERSION" in
		v*) pin_version="$VERSION" ;;
	esac
	say "This download was not checksum-pinned. To require exactly these bytes on another install:"
	say "  VERSION=$pin_version SHA256=$bundle_sha sh install.sh"
fi
say "mothlight listens on 127.0.0.1:4280 by default; any other bind address requires a token."
