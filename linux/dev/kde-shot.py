#!/usr/bin/python3
"""A picture of every screen from KWin (its ScreenShot2 interface), for the KDE test in a container, where Spectacle
waits on a portal for good. KWin allows the interface to programs whose .desktop file asks for it (kde-session.sh
writes one for this Python).  kde-shot.py <out.png>"""
import os
import sys

import gi

gi.require_version('GdkPixbuf', '2.0')
from gi.repository import GdkPixbuf, Gio, GLib  # noqa: E402

bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
r, w = os.pipe()
fds = Gio.UnixFDList.new()
idx = fds.append(w)
res, _ = bus.call_with_unix_fd_list_sync(
    'org.kde.KWin', '/org/kde/KWin/ScreenShot2', 'org.kde.KWin.ScreenShot2', 'CaptureWorkspace',
    GLib.Variant('(a{sv}h)', ({}, idx)), GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NONE, 20000, fds, None)
os.close(w)
meta = res.unpack()[0]
data = bytearray()
while True:
    chunk = os.read(r, 1 << 20)
    if not chunk:
        break
    data += chunk
width, height, stride = meta['width'], meta['height'], meta['stride']
# QImage's 32-bit formats are B, G, R, A in memory: swap to R, G, B, A
data[0::4], data[2::4] = data[2::4], data[0::4]
pix = GdkPixbuf.Pixbuf.new_from_bytes(GLib.Bytes.new(bytes(data)), GdkPixbuf.Colorspace.RGB, True, 8, width, height,
                                      stride)
pix.savev(sys.argv[1], 'png', [], [])
print('shot', sys.argv[1], width, height)
