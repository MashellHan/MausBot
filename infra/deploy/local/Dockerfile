ARG BASE_IMAGE=ghcr.io/milind-soni/openmausbot:latest
FROM ${BASE_IMAGE}
USER root
ARG ENGINES="@anthropic-ai/claude-code @openai/codex"
RUN if [ -n "$ENGINES" ]; then npm install -g $ENGINES; fi
# Grok Build from xAI's own installer, pinned and installed the same way as
# the Cloud image (the Dockerfile's cloud-home target); it signs in from the
# app with a device code into ~/.grok on the data volume. GROK_VERSION= leaves
# it out.
ARG GROK_VERSION=1.0.41
RUN if [ -n "$GROK_VERSION" ]; then \
      mkdir -p /tmp/grok-install \
      && curl -fsSL https://x.ai/cli/install.sh -o /tmp/grok-install/install.sh \
      && HOME=/tmp/grok-install PATH="/tmp/grok-install/.grok/bin:$PATH" bash /tmp/grok-install/install.sh "$GROK_VERSION" \
      && install -m 0755 "$(readlink -f /tmp/grok-install/.grok/bin/grok)" /usr/local/bin/grok \
      && HOME=/tmp/grok-install grok --version | grep -qF "grok $GROK_VERSION " \
      && rm -rf /tmp/grok-install; \
    fi
# BROWSER_GPU=1 (or auto/gl/vulkan) installs GLVND/EGL/GLES/Vulkan loaders and Mesa DRI/Vulkan drivers for Linux GPU passthrough.
ARG BROWSER_GPU=""
RUN case "$BROWSER_GPU" in \
       ""|0|off|false) ;; \
       1|true|yes|on|auto|gl|egl|vaapi|vulkan) apt-get update \
         && apt-get install -y --no-install-recommends libgl1 libegl1 libgles2 libgl1-mesa-dri libvulkan1 mesa-vulkan-drivers \
         && rm -rf /var/lib/apt/lists/* ;; \
       *) echo "BROWSER_GPU takes 1, auto, gl, vulkan, off, or nothing, not $BROWSER_GPU" >&2; exit 1 ;; \
     esac
ENV OMB_BROWSER_GPU=$BROWSER_GPU
USER maus
