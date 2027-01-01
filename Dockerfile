# syntax=docker/dockerfile:1

# Build stage: compiles the Mini App assets, the wirebot executable and the
# agents' ACP adapters, and takes the agents' own programs from their packages.
# Bun compiles only for the platform it runs on, so each architecture's image is
# built on that architecture.
FROM oven/bun:1.5.0 AS build
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
RUN mkdir agents \
    && cp -r node_modules/@openai/codex-linux-*/vendor/* agents/codex \
    && cp node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude agents/

COPY tsconfig.json ./
COPY scripts ./scripts
COPY src ./src

RUN bun run compile

# What runs in the container before the agents are kept from Wirebot (docker/as-agent), with nothing
# of the system: Ubuntu's own setpriv is too old for Landlock.
FROM alpine:3.22 AS boot
RUN apk add --no-cache busybox-static tini-static setpriv libcap-ng \
    && mkdir /boot \
    && cp /sbin/tini-static /boot/tini \
    && cp /bin/busybox.static /boot/busybox \
    && for name in sh true mkdir chown readlink rm cp date; do \
         ln -s busybox /boot/$name; \
       done \
    && cp /lib/ld-musl-*.so.1 /boot/ld.so \
    && cp -L "$(which setpriv)" /usr/lib/libcap-ng.so.0 /boot

# Runtime stage: an Ubuntu machine for the agents. Wirebot, the agents'
# programs and Wirebot's skills live in the image under /wirebot, which the agents can read and
# not change; everything the user should keep across image updates lives in the /data volume, with
# /usr/local and /home/linuxbrew symlinked into it. runit supervises the agents' scripts in
# /data/services.
FROM ubuntu:24.04
ARG TARGETARCH

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      runit ca-certificates curl wget git git-lfs openssh-client gnupg \
      sudo locales tzdata file less procps psmisc htop \
      nano vim-tiny \
      unzip zip tar gzip bzip2 xz-utils zstd \
      jq ripgrep sqlite3 rsync \
      dnsutils iputils-ping netcat-openbsd \
      python3 python3-pip python3-venv pipx \
      build-essential pkg-config \
      ffmpeg imagemagick \
    && rm -rf /var/lib/apt/lists/* \
    # It pings without NET_RAW too, which no agent has (docker/as-agent) and a file that asks for it needs.
    # Its package asks again at each update, for the file that it is told here: there is none.
    && setcap -r /usr/bin/ping \
    && dpkg-divert --local --no-rename --divert /bin/ping.raw --add /bin/ping \
    && locale-gen en_US.UTF-8

# Pinned quick-tunnel and voice-transcription binaries, verified against
# GitHub's published SHA-256 digests (update versions and checksums together).
# Wirebot invokes them from PATH and degrades gracefully when they are absent:
# no quick tunnel without cloudflared, untranscribed voice messages without
# curl-impersonate.
RUN set -eu; \
    case "$TARGETARCH" in \
      arm64) \
        CLOUDFLARED_SHA=405df476437e027fc6d18729a5a77155c0a33a6082aeee60a799a688f3052e66; \
        CURL_ASSET=curl-impersonate-v2.0.0.aarch64-linux-musl.tar.gz; \
        CURL_SHA=38d3822a40db1897f4e1f2d763669dbce1e76019d9d884e615ce3500a0faca2c;; \
      *) \
        CLOUDFLARED_SHA=ec905ea7b7e327ff8abdde8cb64697a2152de74dbcdbf6aec9db8364eb3886cd; \
        CURL_ASSET=curl-impersonate-v2.0.0.x86_64-linux-musl.tar.gz; \
        CURL_SHA=0f3723efb8b5a8712104bcc9b6f617826f646b8efdcafa22b39ca6bc9820f2d0;; \
    esac; \
    mkdir -p /wirebot/bin; \
    curl -fsSL "https://github.com/cloudflare/cloudflared/releases/download/2026.7.2/cloudflared-linux-${TARGETARCH}" \
      -o /wirebot/bin/cloudflared; \
    echo "$CLOUDFLARED_SHA  /wirebot/bin/cloudflared" | sha256sum -c -; \
    curl -fsSL "https://github.com/lexiforest/curl-impersonate/releases/download/v2.0.0/${CURL_ASSET}" \
      -o /tmp/curl-impersonate.tgz; \
    echo "$CURL_SHA  /tmp/curl-impersonate.tgz" | sha256sum -c -; \
    tar -xzf /tmp/curl-impersonate.tgz --no-same-owner -C /wirebot/bin curl-impersonate; \
    rm /tmp/curl-impersonate.tgz; \
    chmod 0755 /wirebot/bin/cloudflared /wirebot/bin/curl-impersonate

# The agents' user owns /data and has passwordless sudo, by a script in place of the real one
# (docker/sudo). A folder cannot be made in the root later (docker/as-agent): these are what people
# and installers make.
RUN userdel -r ubuntu \
    && useradd --uid 1000 --no-create-home --home-dir /data/home --shell /bin/bash wirebot \
    && echo "wirebot ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/wirebot \
    && chmod 0440 /etc/sudoers.d/wirebot \
    && dpkg-divert --local --rename --divert /usr/bin/sudo.real --add /usr/bin/sudo \
    && ln -s /wirebot/bin/sudo /usr/bin/sudo \
    && mkdir -p /data /app /code /nix /src /workspace

# Persistable system surfaces: /usr/local's image content becomes a seed that
# the entrypoint copies into the volume on first boot.
RUN mkdir -p /wirebot/seed \
    && mv /usr/local /wirebot/seed/usr-local \
    && ln -s /data/usr-local /usr/local \
    && ln -s /data/linuxbrew /home/linuxbrew

COPY --from=build /app/dist/wirebot /app/dist/codex-acp /app/dist/claude-agent-acp /wirebot/bin/
COPY --from=build /app/dist/miniapp/public /wirebot/miniapp
COPY --from=build /app/agents /wirebot/agents
COPY capabilities/skills /wirebot/skills
COPY --from=boot /boot /wirebot/boot
COPY docker/start /wirebot/boot/start
COPY docker/as-agent docker/apart docker/read-only docker/sudo /wirebot/bin/
RUN chmod 0755 /wirebot/bin/* /wirebot/boot/start \
    # The build runs as root; the agents' user only needs to read and execute.
    && chmod -R a+rX /wirebot/agents /wirebot/skills /wirebot/miniapp /wirebot/seed
# Wirebot's own loader and libraries: the agents may change the system's. Where these would look
# for more code in the system, they have a folder that does not exist, and that no agent can make:
# files left out of Wirebot's reach would not do, since an agent may put links in their place.
RUN mkdir /wirebot/lib \
    && ldd /wirebot/bin/wirebot | grep -o '/[^ ]*' | xargs cp -Lt /wirebot/lib \
    && mv /wirebot/lib/ld-linux-* /wirebot/lib/ld.so \
    && LC_ALL=C sed -i -E 's#/(usr|lib|var)/#/non/#g; s#/etc/(ld\.so|nss)#/non/\1#g' /wirebot/lib/*
# The certificate authorities of the image, for what Wirebot starts for itself (src/shared/environment.ts).
RUN mkdir /wirebot/authorities && cp /etc/ssl/certs/ca-certificates.crt /wirebot/authorities/

# The workspace keeps its old variable here, so a deployment that set CODEX_WORKSPACE
# keeps its directory and WIREBOT_WORKSPACE still wins over both.
ENV WIREBOT_CONTAINER=1 \
    WIREBOT_DATA_DIR=/data \
    CODEX_WORKSPACE=/data/workspace \
    CODEX_PATH=/wirebot/agents/codex/bin/codex \
    CLAUDE_CODE_EXECUTABLE=/wirebot/agents/claude \
    WIREBOT_SKILLS_DIR=/wirebot/skills \
    WIREBOT_ASSETS_DIR=/wirebot/miniapp \
    HOME=/data/home \
    HOST=0.0.0.0 \
    LANG=en_US.UTF-8 \
    PATH=/wirebot/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

EXPOSE 8787
ENTRYPOINT ["/wirebot/boot/tini", "--", "/wirebot/bin/as-agent", "/wirebot/boot/start"]
CMD ["start"]
