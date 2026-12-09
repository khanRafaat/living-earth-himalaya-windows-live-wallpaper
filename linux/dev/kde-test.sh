#!/bin/sh
# Runs the Linux app under KDE Plasma 6 (headless KWin, two virtual screens, software rendering) in the
# living-earth-kde image, as a normal user, and takes pictures of the screens.
#   docker run --cap-add SYS_NICE ... --entrypoint sh living-earth-kde /src/linux/dev/kde-test.sh
# (KWin's binary carries the realtime-scheduling capability; without SYS_NICE the container may not run it)
set -u
mkdir -p /run/dbus && dbus-daemon --system --fork
id le >/dev/null 2>&1 || useradd -m -s /bin/sh le
chmod 777 /out
exec runuser -u le -- env LE_WAIT="${LE_WAIT:-900}" WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1 \
  dbus-run-session -- sh /src/linux/dev/kde-session.sh
