#!/bin/sh
# A screenshot inside the running KDE test container, from outside it:
#   docker exec -u le <container> sh /src/linux/dev/kde-shot-now.sh /out/now.png
export XDG_RUNTIME_DIR=/tmp/xdg-le WAYLAND_DISPLAY=wayland-0
P=$(ps -u le -o pid,args | grep '^ *[0-9]* sh /src/linux/dev/kde-session.sh' | grep -v grep | head -n 1 | awk '{print $1}')
export DBUS_SESSION_BUS_ADDRESS=$(cat /proc/$P/environ | tr '\0' '\n' | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p')
timeout 40 python3 /src/linux/dev/kde-shot.py "$1" 2>&1 | tail -n 2
