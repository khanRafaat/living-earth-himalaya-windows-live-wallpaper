#!/bin/sh
# The app on Xfce (X11, xfwm4 compositing, xfdesktop with icons), in the living-earth-xfce image, as a normal user.
#   docker run ... --entrypoint sh living-earth-xfce /src/linux/dev/xfce-test.sh
set -u
mkdir -p /run/dbus && dbus-daemon --system --fork
id le >/dev/null 2>&1 || useradd -m -s /bin/sh le
chmod 777 /out
exec runuser -u le -- env LE_WAIT="${LE_WAIT:-900}" WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1 \
  dbus-run-session -- sh /src/linux/dev/xfce-session.sh
