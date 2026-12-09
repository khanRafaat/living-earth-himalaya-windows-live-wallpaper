#!/bin/sh
# Runs the Linux app under a real GNOME Shell (headless, two virtual monitors, software rendering) in the
# living-earth-gnome image, as a normal user, and takes pictures of the screens.
#   docker run ... --entrypoint sh living-earth-gnome /src/linux/dev/gnome-test.sh
#   /src  the repository (read-only)   /out  pictures and logs
set -u
# no systemd in a container: without this folder GNOME Shell uses its stand-in login manager instead of asking logind
rm -rf /run/systemd/seats
# and a system bus, which GNOME Shell needs to start (it has no logind or accounts service on it here: it copes)
mkdir -p /run/dbus && dbus-daemon --system --fork
id le >/dev/null 2>&1 || useradd -m -s /bin/sh le
chmod 777 /out
exec runuser -u le -- env LE_WAIT="${LE_WAIT:-900}" LE_MONITORS="${LE_MONITORS:-}" \
  WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1 dbus-run-session -- sh /src/linux/dev/gnome-session.sh
