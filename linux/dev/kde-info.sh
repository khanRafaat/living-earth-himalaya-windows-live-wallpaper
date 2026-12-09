#!/bin/sh
# KWin's own report (compositing, windows) inside the running KDE test container:
#   docker exec -u le <container> sh /src/linux/dev/kde-info.sh
export XDG_RUNTIME_DIR=/tmp/xdg-le WAYLAND_DISPLAY=wayland-0
P=$(ps -u le -o pid,args | grep '^ *[0-9]* sh /src/linux/dev/kde-session.sh' | head -n 1 | awk '{print $1}')
export DBUS_SESSION_BUS_ADDRESS=$(cat /proc/$P/environ | tr '\0' '\n' | sed -n 's/^DBUS_SESSION_BUS_ADDRESS=//p')
gdbus call --session --dest org.kde.KWin --object-path /KWin --method org.kde.KWin.supportInformation \
  | sed 's/\\n/\n/g' | grep -iE "compositing|OpenGL|QPainter|Compositing Type|^Plugin|layer|Living Earth|plasmashell|desktop|Window #|caption|Namespace|Type:" | head -80
