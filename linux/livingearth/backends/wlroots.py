"""Sway and Hyprland: what is in front, from their own sockets (Sway's i3-style IPC, Hyprland's request socket). Asked
once a second, as the Windows app asks Windows. These desktops have no icons: nothing to keep above the wallpaper.
"""
import json
import os
import socket
import struct

from .. import pace, page

OWN = 'Living Earth Himalaya'


class Sway:
    MAGIC = b'i3-ipc'

    def __init__(self, log):
        self.log = log

    def _ask(self, kind):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(1)
            s.connect(os.environ['SWAYSOCK'])
            s.sendall(self.MAGIC + struct.pack('<II', 0, kind))
            head = b''
            while len(head) < 14:
                head += s.recv(14 - len(head))
            n = struct.unpack('<I', head[6:10])[0]
            body = b''
            while len(body) < n:
                body += s.recv(n - len(body))
        return json.loads(body)

    def screens(self):
        try:
            outs = [o for o in self._ask(3) if o.get('active')]  # GET_OUTPUTS
        except (OSError, ValueError, KeyError):
            return None
        out = []
        for o in outs:
            r = o['rect']
            out.append(page.Screen(r['x'], r['y'], r['width'], r['height'], primary=o.get('primary', False)))
        return out

    def _windows(self):
        tree = self._ask(4)  # GET_TREE
        wins, focused = [], None
        visible_ws = set()
        for o in self._ask(1):  # GET_WORKSPACES
            if o.get('visible'):
                visible_ws.add(o['name'])

        def walk(n, ws):
            nonlocal focused
            if n.get('type') == 'workspace':
                ws = n.get('name')
            for c in n.get('nodes', []) + n.get('floating_nodes', []):
                walk(c, ws)
            if n.get('pid') and ws in visible_ws and n.get('visible', True):
                if (n.get('name') or '').startswith(OWN):
                    if n.get('focused'):
                        focused = 'own'
                    return
                r = n['rect']
                wins.append((r['x'], r['y'], r['width'], r['height']))
                if n.get('focused'):
                    focused = (n, (r['x'], r['y'], r['width'], r['height']))
        walk(tree, None)
        return wins, focused

    def work_in_front(self, mode):
        try:
            wins, focused = self._windows()
        except (OSError, ValueError, KeyError):
            return None
        if focused == 'own':
            return None
        if mode == 'maximized':
            return bool(focused) and (focused[0].get('fullscreen_mode', 0) > 0 or any(
                pace.covers_screen(focused[1], (s.x, s.y, s.w, s.h)) for s in self.screens() or []))
        # a tiling desktop: any window on a screen is work
        return bool(wins)

    def desktop_hidden(self):
        try:
            wins, _ = self._windows()
        except (OSError, ValueError, KeyError):
            return False
        areas = [(s.x, s.y, s.w, s.h) for s in self.screens() or []]
        return pace.desktop_hidden(areas, wins)

    def show_desktop(self, on):
        pass  # tiling: windows can't be put down for a moment; arranging covers them anyway

    def close(self):
        pass


class Hyprland:
    def __init__(self, log):
        self.log = log
        rt = os.environ.get('XDG_RUNTIME_DIR', '/tmp')
        sig = os.environ['HYPRLAND_INSTANCE_SIGNATURE']
        self.path = next((p for p in (os.path.join(rt, 'hypr', sig, '.socket.sock'),
                                      os.path.join('/tmp/hypr', sig, '.socket.sock')) if os.path.exists(p)), None)

    def _ask(self, what):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(1)
            s.connect(self.path)
            s.sendall(('j/' + what).encode())
            data = b''
            while True:
                chunk = s.recv(65536)
                if not chunk:
                    break
                data += chunk
        return json.loads(data)

    def screens(self):
        try:
            mons = self._ask('monitors')
        except (OSError, ValueError, TypeError):
            return None
        out = []
        for m in mons:
            w = int(m['width'] / m.get('scale', 1))
            h = int(m['height'] / m.get('scale', 1))
            res = m.get('reserved', [0, 0, 0, 0])
            out.append(page.Screen(m['x'], m['y'], w, h, m['x'] + res[0], m['y'] + res[1], w - res[0] - res[2],
                                   h - res[1] - res[3], primary=m.get('focused', False)))
        return out

    def _windows(self):
        mons = self._ask('monitors')
        shown = {m['activeWorkspace']['id'] for m in mons}
        wins = []
        for c in self._ask('clients'):
            if not c.get('mapped') or c.get('hidden') or c['workspace']['id'] not in shown:
                continue
            if (c.get('title') or '').startswith(OWN):
                continue
            wins.append((c['at'][0], c['at'][1], c['size'][0], c['size'][1]))
        return wins

    def work_in_front(self, mode):
        try:
            act = self._ask('activewindow')
            wins = self._windows()
        except (OSError, ValueError, TypeError, KeyError):
            return None
        if act and (act.get('title') or '').startswith(OWN):
            return None
        if mode == 'maximized':
            return bool(act) and bool(act.get('fullscreen'))
        return bool(wins)

    def desktop_hidden(self):
        try:
            wins = self._windows()
        except (OSError, ValueError, TypeError, KeyError):
            return False
        return pace.desktop_hidden([(s.wx, s.wy, s.ww, s.wh) for s in self.screens() or []], wins)

    def show_desktop(self, on):
        pass

    def close(self):
        pass
