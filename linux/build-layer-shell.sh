#!/bin/sh
# Builds gtk4-layer-shell (MIT, https://github.com/wmww/gtk4-layer-shell) for this machine into <out>/<machine>/, for
# the tarball and the .deb: Ubuntu 24.04 and Mint 22 don't package it, and KDE Plasma, Sway and Hyprland need it.
# Built on Ubuntu 24.04, so it runs on it and on anything newer. Fedora, openSUSE and Arch use their own package.
#   linux/build-layer-shell.sh <out>
set -eu
VERSION=v1.3.0
OUT=${1:?where}
M=$(uname -m)
SRC=$(mktemp -d)
trap 'rm -rf "$SRC"' EXIT
if command -v apt-get >/dev/null && [ "$(id -u)" = 0 ]; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends git meson ninja-build gcc pkg-config libgtk-4-dev libwayland-dev \
    wayland-protocols ca-certificates >/dev/null
fi
git clone -q --depth 1 --branch "$VERSION" https://github.com/wmww/gtk4-layer-shell.git "$SRC/s"
cd "$SRC/s"
meson setup build -Dintrospection=false -Dvapi=false -Dexamples=false -Ddocs=false -Dtests=false \
  --buildtype=release >/dev/null
ninja -C build >/dev/null
mkdir -p "$OUT/$M"
cp -L build/src/libgtk4-layer-shell.so.0 "$OUT/$M/" 2>/dev/null || cp -L "$(find build -name 'libgtk4-layer-shell.so.0' | head -n 1)" "$OUT/$M/"
strip --strip-unneeded "$OUT/$M/libgtk4-layer-shell.so.0" || true
echo "gtk4-layer-shell $VERSION for $M: $OUT/$M/libgtk4-layer-shell.so.0"
