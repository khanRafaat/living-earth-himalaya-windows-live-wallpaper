#!/bin/sh
# What GNOME Shell's Mutter offers an extension, in the GNOME version of this image.
gnome-shell --version
ls /usr/lib/x86_64-linux-gnu/ | grep -i mutter
for d in /usr/lib/x86_64-linux-gnu/mutter-*; do T=$d; done
GI_TYPELIB_PATH=$T python3 - <<'EOF'
import gi, os, glob
ver = sorted(glob.glob('/usr/lib/x86_64-linux-gnu/mutter-*'))[-1].split('-')[-1]
gi.require_version('Meta', ver)
from gi.repository import Meta
print('Meta', ver)
print('WaylandClient:', [m for m in dir(Meta.WaylandClient) if not m.startswith('_')])
print('Window:', [m for m in dir(Meta.Window) if any(k in m for k in ('below', 'skip', 'stick', 'type', 'layer', 'desktop'))])
EOF
gnome-shell --help 2>&1 | grep -iE 'headless|virtual|unsafe|nested|devkit|wayland'
