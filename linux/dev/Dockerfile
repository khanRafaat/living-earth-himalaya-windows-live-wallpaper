# A Linux to try the Linux app in, on a PC without one: Ubuntu 24.04 with GTK 4, WebKitGTK 6.0 and a virtual screen.
# Drawing is always on the processor (Mesa llvmpipe), never on a graphics chip: tests never use the GPU.
#
#   docker build -t living-earth-dev linux/dev
#   docker run --rm -v "<repo>:/src:ro" -v "<out>:/out" living-earth-dev python3 /src/linux/dev/gate.py
FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive \
    LIBGL_ALWAYS_SOFTWARE=1 \
    GALLIUM_DRIVER=llvmpipe \
    NO_AT_BRIDGE=1
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-gi python3-gi-cairo gir1.2-gtk-4.0 gir1.2-webkit-6.0 gir1.2-secret-1 \
      libgl1-mesa-dri libegl-mesa0 mesa-utils xvfb xauth dbus dbus-x11 \
      fonts-dejavu-core ca-certificates \
    && (apt-get install -y --no-install-recommends libgtk4-layer-shell0 gir1.2-gtk4layershell-1.0 || true) \
    && rm -rf /var/lib/apt/lists/*
COPY run.sh /usr/local/bin/le-run
RUN chmod +x /usr/local/bin/le-run
ENTRYPOINT ["/usr/local/bin/le-run"]
