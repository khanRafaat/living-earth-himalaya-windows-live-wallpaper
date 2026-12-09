#!/bin/sh
# Runs a command on a virtual screen with a session bus, as a desktop would give it.
set -e
exec dbus-run-session -- xvfb-run -a -s "-screen 0 1600x900x24 +extension GLX" "$@"
