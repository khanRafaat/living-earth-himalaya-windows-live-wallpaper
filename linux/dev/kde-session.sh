#!/bin/sh
# The user's side of kde-test.sh: KWin and plasmashell (the desktop with its icons), then the app through its launcher.
set -u
OUT=/out
export HOME=/home/le XDG_RUNTIME_DIR=/tmp/xdg-le XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=KDE KDE_FULL_SESSION=true
export KDE_SESSION_VERSION=6 QT_QPA_PLATFORM=wayland GTK_A11Y=none NO_AT_BRIDGE=1
mkdir -p -m 700 $XDG_RUNTIME_DIR
mkdir -p $HOME/Desktop $HOME/.config/living-earth
touch $HOME/Desktop/notes.txt $HOME/Desktop/photo.jpg; mkdir -p $HOME/Desktop/Projects
printf 'quality=eco\nwindowsbackground=off\n' > $HOME/.config/living-earth/settings.ini
# no screen lock while the test waits
printf '[Daemon]\nAutolock=false\nLockOnResume=false\n' > $HOME/.config/kscreenlockerrc
# KWin lets a program take screenshots when its .desktop file asks for it: this Python, for kde-shot.py
mkdir -p $HOME/.local/share/applications
printf '[Desktop Entry]\nType=Application\nName=Test shots\nExec=%s\nNoDisplay=true\nX-KDE-DBUS-Restricted-Interfaces=org.kde.KWin.ScreenShot2\n' \
  "$(readlink -f /usr/bin/python3)" > $HOME/.local/share/applications/le-test-shot.desktop

kwin_wayland --virtual --width 1600 --height 900 --output-count 2 --socket wayland-0 > $OUT/kwin.log 2>&1 &
export WAYLAND_DISPLAY=wayland-0
for i in $(seq 1 60); do [ -S $XDG_RUNTIME_DIR/wayland-0 ] && break; sleep 1; done
plasmashell > $OUT/plasmashell.log 2>&1 &
sleep 25
shot() { timeout 40 python3 /src/linux/dev/kde-shot.py "$OUT/$1.png" >> $OUT/shots.log 2>&1; }
shot 0-before

cd /src/linux
LE_APP_DIR=/src/linux LE_LOG_STDOUT=1 nice -n 10 python3 -I /src/linux/packaging/living-earth-himalaya --mode=desktop \
  > $OUT/app.log 2>&1 &
for i in $(seq 1 $LE_WAIT); do
  grep -q 'page: ready' $OUT/app.log 2>/dev/null && break
  sleep 1
done
sleep 10
grep -o "leHostState('[a-z]*'" $HOME/.local/share/living-earth/page-*/host/state.js
shot 1-wallpaper

# an app in front: the wallpaper should hold
python3 - > $OUT/editor.log 2>&1 <<'EOF' &
import gi
gi.require_version('Gtk', '4.0')
from gi.repository import Gtk, GLib
app = Gtk.Application(application_id='test.Editor')
def act(a):
    w = Gtk.ApplicationWindow(application=a, title='An app at work')
    w.set_default_size(900, 600)
    w.set_child(Gtk.Label(label='An app in front'))
    w.present()
    GLib.timeout_add_seconds(30, a.quit)
app.connect('activate', act)
app.run([])
EOF
sleep 10
echo "with an app:"; grep -o "leHostState('[a-z]*'" $HOME/.local/share/living-earth/page-*/host/state.js
shot 2-app-in-front
sleep 28
echo "after it closed:"; grep -o "leHostState('[a-z]*'" $HOME/.local/share/living-earth/page-*/host/state.js
python3 -I /src/linux/packaging/living-earth-himalaya --exit
sleep 4
shot 3-after-exit
cp $HOME/.local/state/living-earth/host.log $OUT/host.log 2>/dev/null
echo done
