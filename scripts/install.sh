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
#     Downloads mothlight.js from that tag or branch (default: main).
#
#   curl -fsSLo install.sh https://raw.githubusercontent.com/k1yr5/mothlight/main/scripts/install.sh
#   less install.sh && sh install.sh
#     Save the script, read it, then run it. Do not pipe it straight from curl into sh: save it
#     first so you can inspect what runs on your machine.
#
# The script downloads exactly one file,
#   https://raw.githubusercontent.com/k1yr5/mothlight/<VERSION>/mothlight.js
# checks that Node.js 22.5 or newer is available, verifies the bundle runs, marks it executable
# and prints the next steps.

set -eu

REPO="k1yr5/mothlight"
VERSION="${VERSION:-main}"

say() {
	printf '%s\n' "$*"
}

fail() {
	printf 'install.sh: %s\n' "$*" >&2
	exit 1
}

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
	curl -fsSL "$url" -o "$tmp" || fail "download failed: $url"
elif command -v wget >/dev/null 2>&1; then
	wget -q "$url" -O "$tmp" || fail "download failed: $url"
else
	fail "curl or wget is required to download mothlight.js."
fi

# Make sure we received the bundle and not an error page.
[ -s "$tmp" ] || fail "the downloaded file is empty."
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

# ---------- 4. Install ----------
chmod 755 "$tmp" || fail "could not make '$tmp' executable."
mv -f "$tmp" "$target" || fail "could not move mothlight.js to '$target'."
trap - EXIT HUP INT TERM

# ---------- 5. Next steps ----------
say ""
bundle_version="${reported#mothlight }"
say "Installed mothlight $bundle_version ($VERSION) to $target"
say "Node.js v$node_version detected."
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
say "mothlight listens on 127.0.0.1:4280 by default; any other bind address requires a token."
