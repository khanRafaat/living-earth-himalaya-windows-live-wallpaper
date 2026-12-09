#!/bin/sh
set -u
OUT=/out
export HOME=/home/le XDG_RUNTIME_DIR=/tmp/xdg-le XDG_SESSION_TYPE=x11 XDG_CURRENT_DESKTOP=XFCE GTK_A11Y=none NO_AT_BRIDGE=1
mkdir -p -m 700 $XDG_RUNTIME_DIR
mkdir -p $HOME/Desktop $HOME/.config/living-earth
touch $HOME/Desktop/notes.txt $HOME/Desktop/photo.jpg; mkdir -p $HOME/Desktop/Projects
printf 'quality=eco\nwindowsbackground=off\n' > $HOME/.config/living-earth/settings.ini
Xvfb :5 -screen 0 1600x900x24 +extension GLX +extension Composite > $OUT/xvfb.log 2>&1 &
export DISPLAY=:5
sleep 2
xfwm4 --compositor=on > $OUT/xfwm4.log 2>&1 &
sleep 2
xfdesktop > $OUT/xfdesktop.log 2>&1 &
sleep 8
shot() { import -window root "$OUT/$1.png"; }
stack() { echo "$1:"; wmctrl -l -G 2>/dev/null; xprop -root _NET_CLIENT_LIST_STACKING; }
shot 0-before
cd /src/linux
LE_APP_DIR=/src/linux LE_LOG_STDOUT=1 nice -n 10 python3 -I /src/linux/packaging/living-earth-himalaya --mode=desktop \
  > $OUT/app.log 2>&1 &
for i in $(seq 1 $LE_WAIT); do grep -q 'page: ready' $OUT/app.log 2>/dev/null && break; sleep 1; done
sleep 10
stack "on the desktop"
grep -o "leHostState('[a-z]*'" $HOME/.local/share/living-earth/page-*/host/state.js
shot 1-wallpaper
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
