#!/bin/sh
# Living Earth Himalaya for Linux: the one-line installer.
#
#   curl -fsSL https://khanrafaat.github.io/living-earth-himalaya-windows-live-wallpaper/install.sh | sh
#
# It finds your system's package manager and installs the app's package from the project's GitHub releases, which
# brings in everything the app needs (the system asks for your password once). On a system with neither apt, dnf nor
# zypper, it installs what the app needs with your package manager and puts the app in your home folder. Then it opens
# the app's settings window: choose your place, click Set wallpaper, done.
#
# Nothing else is touched. To remove it later: your package manager (living-earth-himalaya), or for a home-folder copy
#   rm -rf ~/.local/lib/living-earth-himalaya ~/.local/bin/living-earth-himalaya
set -eu
REPO=khanRafaat/living-earth-himalaya-windows-live-wallpaper
API=https://api.github.com/repos/$REPO/releases?per_page=15
say() { printf '\033[1m%s\033[0m\n' "$*"; }
die() { printf 'Living Earth Himalaya: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = Linux ] || die "this installer is for Linux. Windows: download the .exe from the project page."
command -v curl >/dev/null || die "curl is needed."
if [ "$(id -u)" = 0 ]; then SUDO=""; else
  SUDO=$(command -v sudo || command -v doas || true)
  [ -n "$SUDO" ] || die "sudo (or doas) is needed to install packages."
fi
. /etc/os-release 2>/dev/null || true
IDS=" ${ID:-} ${ID_LIKE:-} "
case "$IDS" in
  *" debian "*|*" ubuntu "*) FAMILY=debian ;;
  *" fedora "*|*" rhel "*) FAMILY=fedora ;;
  *suse*) FAMILY=suse ;;
  *" arch "*) FAMILY=arch ;;
  *) FAMILY=other ;;
esac

# The newest release that has the Linux files (a beta while there is no other)
say "Looking for the newest Living Earth Himalaya for Linux..."
JSON=$(curl -fsSL -H 'Accept: application/vnd.github+json' "$API") || die "GitHub could not be reached."
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
printf '%s' "$JSON" > "$TMP/releases.json"
# "<address> <sha256>" of the newest release's file whose name ends as asked
asset() {
  python3 - "$TMP/releases.json" "$1" <<'EOF'
import json, sys
for rel in json.load(open(sys.argv[1])):
    if rel.get('draft'):
        continue
    for a in rel.get('assets', []):
        if a['name'].endswith(sys.argv[2]):
            print(a['browser_download_url'], (a.get('digest') or '').replace('sha256:', '') or '-')
            sys.exit(0)
EOF
}
fetch() {
  command -v python3 >/dev/null || die "Python 3 is needed."
  set -- $(asset "$1")
  URL=${1:-}; WANT=${2:--}
  [ -n "$URL" ] || die "no Linux download found in the releases yet."
  case "$URL" in https://github.com/$REPO/releases/download/*) ;; *) die "unexpected download address: $URL" ;; esac
  FILE=$TMP/$(basename "$URL")
  say "Downloading $(basename "$URL")..."
  curl -fL --progress-bar -o "$FILE" "$URL"
  # the SHA-256 GitHub gives for the file
  if [ "$WANT" != - ]; then
    HAVE=$(sha256sum "$FILE" | cut -d' ' -f1)
    [ "$HAVE" = "$WANT" ] || die "the download's SHA-256 is not the one GitHub gives. Nothing was installed."
  fi
}

case "$FAMILY" in
  debian)
    fetch '_all.deb'
    say "Installing it and what it needs (your password may be asked)..."
    $SUDO apt-get update -qq || true
    $SUDO apt-get install -y "$FILE"
    ;;
  fedora)
    fetch '.noarch.rpm'
    say "Installing it and what it needs (your password may be asked)..."
    $SUDO dnf install -y "$FILE"
    ;;
  suse)
    fetch '.noarch.rpm'
    say "Installing it and what it needs (your password may be asked)..."
    $SUDO zypper --non-interactive install --allow-unsigned-rpm "$FILE"
    ;;
  *)
    if [ "$FAMILY" = arch ]; then
      say "Installing what it needs with pacman (your password may be asked)..."
      $SUDO pacman -S --needed --noconfirm python python-gobject python-cairo gtk4 webkitgtk-6.0 libsecret gtk4-layer-shell geoclue
    else
      say "This system's package manager isn't one this installer knows. The app needs: Python 3.10+, PyGObject,"
      say "GTK 4 and WebKitGTK 6.0 (and, for KDE, Sway and Hyprland, gtk4-layer-shell). Installing the app itself now."
    fi
    fetch '-linux.tar.gz'
    mkdir -p "$HOME/.local/lib" "$HOME/.local/bin" "$HOME/.local/share/applications" \
             "$HOME/.local/share/icons/hicolor/scalable/apps"
    rm -rf "$HOME/.local/lib/living-earth-himalaya"
    tar -xzf "$FILE" -C "$HOME/.local/lib"
    A=$HOME/.local/lib/living-earth-himalaya
    ln -sf "$A/living-earth-himalaya" "$HOME/.local/bin/living-earth-himalaya"
    sed "s|^Exec=living-earth-himalaya|Exec=$HOME/.local/bin/living-earth-himalaya|" \
      "$A/share/io.github.khanrafaat.LivingEarthHimalaya.desktop" \
      > "$HOME/.local/share/applications/io.github.khanrafaat.LivingEarthHimalaya.desktop"
    cp "$A/icons/hicolor/scalable/apps/"*.svg "$HOME/.local/share/icons/hicolor/scalable/apps/"
    ;;
esac

say "Installed. Opening Living Earth Himalaya..."
if command -v living-earth-himalaya >/dev/null; then L=living-earth-himalaya; else L=$HOME/.local/bin/living-earth-himalaya; fi
if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
  nohup "$L" >/dev/null 2>&1 &
  say "Choose your place in the window that opened, then click Set wallpaper."
else
  say "Open Living Earth Himalaya from your app menu to set it up."
fi
