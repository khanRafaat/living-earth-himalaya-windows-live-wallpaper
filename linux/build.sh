#!/bin/sh
# Builds the Linux downloads from the repository:
#   dist/LivingEarthHimalaya-<v>-linux.tar.gz        the app (the updater and the one-line installer use it)
#   dist/living-earth-himalaya_<v>_all.deb           Ubuntu, Mint, Debian, Pop!_OS, Zorin, KDE neon
#   dist/living-earth-himalaya-<v>-1.noarch.rpm      Fedora, openSUSE
# The version is linux/livingearth/version.py's. Runs on Linux (CI, or the living-earth-dev container) with dpkg-deb
# and rpmbuild. LAYER_SHELL_LIBS=<dir> holds gtk4-layer-shell built for each machine (<dir>/x86_64/, <dir>/aarch64/):
# Ubuntu 24.04 doesn't package it, so the tarball and the .deb carry it (build-layer-shell.sh makes it).
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(dirname "$HERE")
OUT=${OUT:-$REPO/dist}
V=$(sed -n "s/^VERSION = '\(.*\)'/\1/p" "$HERE/livingearth/version.py")
DEBV=$(echo "$V" | sed 's/-/~/; s/\.\([0-9]*\)$/.\1/')          # 3.1.0-beta.1 -> 3.1.0~beta.1 (sorts before 3.1.0)
RPMV=$(echo "$V" | cut -d- -f1)                                   # 3.1.0
RPMR=$(echo "$V" | grep -q -- - && echo "0.$(echo "$V" | cut -d- -f2)" || echo 1)   # 0.beta.1 or 1
ID=io.github.khanrafaat.LivingEarthHimalaya
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"
echo "building $V (deb $DEBV, rpm $RPMV-$RPMR)"

# ---- the app's folder, as it is installed: living-earth-himalaya/
APP=$WORK/living-earth-himalaya
mkdir -p "$APP/page/host" "$APP/share"
cp -r "$HERE/livingearth" "$APP/"
find "$APP/livingearth" -name '__pycache__' -prune -exec rm -rf {} +
cp "$REPO/index.html" "$APP/page/"
cp -r "$REPO/src" "$APP/page/"
cp -r "$REPO/host/stills" "$APP/page/host/"
cp "$REPO/host/banner.jpg" "$APP/page/host/"
cp -r "$HERE/gnome-extension" "$APP/"
cp "$HERE/packaging/living-earth-himalaya" "$APP/"
chmod 755 "$APP/living-earth-himalaya"
mkdir -p "$APP/icons/hicolor/scalable/apps"
cp "$HERE/packaging/$ID.svg" "$APP/icons/hicolor/scalable/apps/"
cp "$HERE/packaging/$ID.desktop" "$HERE/packaging/$ID.metainfo.xml" "$APP/share/"
cp "$REPO/LICENSE" "$APP/"
if [ -n "${LAYER_SHELL_LIBS:-}" ]; then
  for m in x86_64 aarch64; do
    if [ -f "$LAYER_SHELL_LIBS/$m/libgtk4-layer-shell.so.0" ]; then
      mkdir -p "$APP/lib/$m"
      cp "$LAYER_SHELL_LIBS/$m/libgtk4-layer-shell.so.0" "$APP/lib/$m/"
    fi
  done
fi
find "$APP" -type d -exec chmod 755 {} +
find "$APP" -type f ! -name living-earth-himalaya -exec chmod 644 {} +

TAR=$OUT/LivingEarthHimalaya-$V-linux.tar.gz
tar -C "$WORK" --owner=0 --group=0 --numeric-owner --sort=name -czf "$TAR" living-earth-himalaya
echo "  $TAR"

# ---- installed in the system's places (both packages)
root() {
  RT=$1
  mkdir -p "$RT/usr/lib" "$RT/usr/bin" "$RT/usr/share/applications" "$RT/usr/share/metainfo" \
           "$RT/usr/share/icons/hicolor/scalable/apps" "$RT/usr/share/doc/living-earth-himalaya"
  cp -r "$APP" "$RT/usr/lib/living-earth-himalaya"
  ln -s ../lib/living-earth-himalaya/living-earth-himalaya "$RT/usr/bin/living-earth-himalaya"
  cp "$HERE/packaging/$ID.desktop" "$RT/usr/share/applications/"
  cp "$HERE/packaging/$ID.metainfo.xml" "$RT/usr/share/metainfo/"
  cp "$HERE/packaging/$ID.svg" "$RT/usr/share/icons/hicolor/scalable/apps/"
  cp "$REPO/LICENSE" "$RT/usr/share/doc/living-earth-himalaya/copyright"
}

# ---- .deb: the system's installer brings every dependency (Depends) after the password
if command -v dpkg-deb >/dev/null; then
  D=$WORK/deb
  root "$D"
  mkdir -p "$D/DEBIAN"
  SIZE=$(du -sk "$D/usr" | cut -f1)
  cat > "$D/DEBIAN/control" <<EOF
Package: living-earth-himalaya
Version: $DEBV
Architecture: all
Maintainer: Khan Rafaat Abtahe <rafaatabtahe@gmail.com>
Installed-Size: $SIZE
Depends: python3 (>= 3.10), python3-gi, python3-gi-cairo, gir1.2-gtk-4.0, gir1.2-webkit-6.0
Recommends: gir1.2-secret-1, geoclue-2.0, libgtk4-layer-shell0
Section: x11
Priority: optional
Homepage: https://khanrafaat.github.io/living-earth-himalaya-windows-live-wallpaper/
Description: Live Himalayan wallpaper that follows the real sky and your weather
 A real-time Himalayan panorama behind the desktop icons. Its sun, moon, stars,
 clouds, wind, rain and snow follow the real sky and the local weather. It holds
 still while an app is in front, and spans several monitors as one view.
EOF
  # after install and removal: the menu and the icon show at once
  cat > "$D/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
command -v update-desktop-database >/dev/null && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t /usr/share/icons/hicolor || true
EOF
  cp "$D/DEBIAN/postinst" "$D/DEBIAN/postrm"
  chmod 755 "$D/DEBIAN/postinst" "$D/DEBIAN/postrm"
  DEB=$OUT/living-earth-himalaya_${DEBV}_all.deb
  dpkg-deb --root-owner-group -Zxz --build "$D" "$DEB" >/dev/null
  echo "  $DEB"
fi

# ---- .rpm: Fedora and openSUSE bring every dependency (Requires). They package gtk4-layer-shell, so no copy of it.
if command -v rpmbuild >/dev/null; then
  R=$WORK/rpm
  mkdir -p "$R/SOURCES" "$R/SPECS" "$R/BUILD" "$R/RPMS" "$R/SRPMS"
  root "$R/SOURCES/root"
  rm -rf "$R/SOURCES/root/usr/lib/living-earth-himalaya/lib"
  cat > "$R/SPECS/living-earth-himalaya.spec" <<EOF
Name:           living-earth-himalaya
Version:        $RPMV
Release:        $RPMR
Summary:        Live Himalayan wallpaper that follows the real sky and your weather
License:        MIT
URL:            https://khanrafaat.github.io/living-earth-himalaya-windows-live-wallpaper/
BuildArch:      noarch
Requires:       python3 >= 3.10
Requires:       (python3-gobject or python3-gobject-base)
Requires:       (python3-cairo or python3-pycairo)
Requires:       (gtk4 or typelib-1_0-Gtk-4_0)
Requires:       (webkitgtk6.0 or typelib-1_0-WebKit-6_0)
Recommends:     (libsecret or typelib-1_0-Secret-1)
Recommends:     gtk4-layer-shell
Recommends:     (geoclue2)
%define __brp_mangle_shebangs /bin/true
%define _build_id_links none

%description
A real-time Himalayan panorama behind the desktop icons. Its sun, moon, stars,
clouds, wind, rain and snow follow the real sky and the local weather. It holds
still while an app is in front, and spans several monitors as one view.

%install
cp -a %{_sourcedir}/root/. %{buildroot}/

%files
/usr/lib/living-earth-himalaya
/usr/bin/living-earth-himalaya
/usr/share/applications/$ID.desktop
/usr/share/metainfo/$ID.metainfo.xml
/usr/share/icons/hicolor/scalable/apps/$ID.svg
%doc /usr/share/doc/living-earth-himalaya/copyright
EOF
  rpmbuild --quiet --define "_topdir $R" -bb "$R/SPECS/living-earth-himalaya.spec"
  RPM=$OUT/living-earth-himalaya-$RPMV-$RPMR.noarch.rpm
  cp "$R/RPMS/noarch/"*.rpm "$RPM"
  echo "  $RPM"
fi
( cd "$OUT" && sha256sum LivingEarthHimalaya-$V-linux.tar.gz living-earth-himalaya_*"$DEBV"* living-earth-himalaya-$RPMV-$RPMR* 2>/dev/null ) \
  > "$OUT/SHA256SUMS-linux.txt" || true
