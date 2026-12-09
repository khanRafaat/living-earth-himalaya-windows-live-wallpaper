#!/bin/sh
# The user's side of gnome-test.sh: GNOME Shell with the app's extension and the desktop icons, then the app.
set -u
OUT=/out
UUID=livingearth@khanrafaat.github.io
export HOME=/home/le XDG_RUNTIME_DIR=/tmp/xdg-le XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=ubuntu:GNOME
export GTK_A11Y=none NO_AT_BRIDGE=1
mkdir -p -m 700 $XDG_RUNTIME_DIR
mkdir -p $HOME/.local/share/gnome-shell/extensions $HOME/Desktop $HOME/.config/living-earth
cp -r /src/linux/gnome-extension/$UUID $HOME/.local/share/gnome-shell/extensions/
touch $HOME/Desktop/notes.txt $HOME/Desktop/photo.jpg; mkdir -p $HOME/Desktop/Projects
# eco quality: the scene bakes sooner on the processor
printf 'quality=eco\nwindowsbackground=off\n' > $HOME/.config/living-earth/settings.ini
gsettings set org.gnome.shell disable-user-extensions false
gsettings set org.gnome.shell enabled-extensions "['$UUID', 'ding@rastersoft.com']"
gsettings set org.gnome.desktop.background picture-uri 'file:///usr/share/backgrounds/warty-final-ubuntu.png'

LE_TEST_SHOTS=1 gnome-shell --headless --wayland --no-x11 ${LE_MONITORS:---virtual-monitor 1600x900 --virtual-monitor 1024x768} \
  > $OUT/gnome-shell.log 2>&1 &
SHELL_PID=$!
export WAYLAND_DISPLAY=wayland-0
EXT="--session --dest io.github.khanrafaat.LivingEarthHimalaya.Shell --object-path /io/github/khanrafaat/LivingEarthHimalaya/Shell"
M=io.github.khanrafaat.LivingEarthHimalaya.Shell
for i in $(seq 1 60); do
  gdbus call $EXT --method $M.Version >/dev/null 2>&1 && break
  sleep 1
done
echo "extension: $(gdbus call $EXT --method $M.Version)"
shot() { gdbus call -t 90 $EXT --method $M.Shot "$OUT/$1.png" >/dev/null; }
state() { echo "$1: $(gdbus call $EXT --method $M.State desktop) maximized $(gdbus call $EXT --method $M.State maximized)"; \
  gdbus call $EXT --method $M.Windows | sed 's/},{/},\n  {/g'; }
sleep 8
shot 0-before

cd /src/linux
LE_LOG_STDOUT=1 nice -n 10 python3 -m livingearth --mode=desktop > $OUT/app.log 2>&1 &
for i in $(seq 1 $LE_WAIT); do
  grep -q 'page: ready' $OUT/app.log 2>/dev/null && break
  sleep 1
done
sleep 10
echo "screens: $(gdbus call $EXT --method $M.Screens)"
state "on the desktop"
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
sleep 8
state "with an app"
grep -o "leHostState('[a-z]*'" $HOME/.local/share/living-earth/page-*/host/state.js
shot 2-app-in-front
sleep 28
state "after it closed"
grep -o "leHostState('[a-z]*'" $HOME/.local/share/living-earth/page-*/host/state.js
python3 -m livingearth --exit
sleep 4
shot 3-after-exit
cp $HOME/.local/state/living-earth/host.log $OUT/host.log 2>/dev/null
kill $SHELL_PID 2>/dev/null
echo done
