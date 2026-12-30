# The Shoutory image: built on the official Node image, run on a distroless Node with no shell. Every image is named
# by version and digest, with the date its digest was read on the line above; a newer digest is a reviewed change.
#
# Build:  docker build -f docker/Dockerfile --build-arg SHOUTORY_RELEASE_CHANNEL=stable -t shoutory .
ARG SHOUTORY_RELEASE_CHANNEL=stable

# Node 26.15.1 on Debian 13 slim, same glibc as the runtime base below. The tag was last updated 2026-12-19.
# Taken under 14 days old, until 2026-12-31: 26.15.0 and 26.15.1 are security releases (CVE-2026-143945 among them).
# Index digest read 2026-12-26.
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
# pnpm 12.29.0 is copied from its official image as it is, with no install script (published 2026-12-10; index digest read 2026-12-26).
COPY --from=ghcr.io/pnpm/pnpm:12.29.0@sha256:c1e1c5314d3d41c540c138073b33094f482ebbff3e8b6f80e3ad62157664377c /opt/pnpm /opt/pnpm
ENV PATH=/opt/pnpm:$PATH
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
# A nightly image has no release tag, so its About page links the commit it was built from; a release leaves it empty.
ARG SHOUTORY_SOURCE_COMMIT=""
RUN pnpm run build
# The runtime keeps the repository layout, so only production dependencies are installed again, from the lockfile, for
# the api and what it depends on; the build output stays where it is.
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules packages/providers/*/node_modules \
  && pnpm install --frozen-lockfile --prod --filter @shoutory/api... \
  && mkdir /data /ledger

# ffprobe and ffmpeg, an LGPL-only build from pinned FFmpeg source that reads and writes local files only (the probe of an
# uploaded video, and its stream copy without metadata). The toolchain comes from Debian's package index at build time and
# is never copied out; the shipped input is the tarball, FFmpeg 9.0.3 of 2026-11-28, pinned by sha256 (its signature was
# checked once against the release key; docs/dependencies.md).
# The same Debian 13 base as the build stage above, so the binary links the glibc the distroless runtimes carry. Index digest read 2026-12-26.
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS ffmpeg
RUN apt-get -o Acquire::Retries=5 update \
  && apt-get -o Acquire::Retries=5 install -y --no-install-recommends gcc make libc6-dev xz-utils curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
# ffmpeg.org does not always answer, so two other places that keep the same tarball follow it. The sha256 is what is
# trusted, not the place: a source that fails, or gives other bytes, is left for the next one.
RUN version=9.0.3; \
  sha256=ca9648b3add91f598ae8fecdddc18d8e58adc210efff22fd14a3ed39664aa7da; \
  file="ffmpeg-$version.tar.xz"; \
  for url in "https://ffmpeg.org/releases/$file" \
    "https://sources.buildroot.net/ffmpeg/$file" \
    "https://src.fedoraproject.org/repo/pkgs/rpms/ffmpeg/$file/sha512/028458a64e990bf9a042a69688eee1ee17d14878398f813e0d99700a2cb38fc420640967f78e037f3ac3f67e02452b638940ac0705828d7ae038d191a420a4b7/$file"; do \
    curl --fail --silent --show-error --location --proto =https --proto-redir =https --max-redirs 5 \
      --connect-timeout 20 --max-time 300 --retry 2 --retry-delay 5 --retry-all-errors -o ffmpeg.tar.xz "$url" \
      && echo "$sha256  ffmpeg.tar.xz" | sha256sum -c - && exit 0; \
    rm -f ffmpeg.tar.xz; \
  done; \
  echo "no source gave the pinned file" >&2; exit 1
# No GPL or nonfree option, no network, no encoder or decoder, one protocol (file), the two demuxers a video upload needs
# and the three muxers that write its copy back in the container it came in.
RUN tar -xJf ffmpeg.tar.xz --strip-components=1 \
  && ./configure --disable-everything --disable-autodetect --disable-network --disable-doc \
    --disable-ffplay --disable-x86asm \
    --enable-protocol=file --enable-demuxer=mov,matroska --enable-muxer=mp4,mov,webm \
  && make -j"$(nproc)" ffmpeg ffprobe \
  && install -s ffmpeg ffprobe /usr/local/bin/ \
  && ldd /usr/local/bin/ffmpeg /usr/local/bin/ffprobe \
  && ! ldd /usr/local/bin/ffmpeg /usr/local/bin/ffprobe | grep -q "not found"

# The files both images carry, one copy of the layout: the repository files the runtime needs, and the two folders it
# writes.
FROM scratch AS app
WORKDIR /app
# The root package.json holds the version the admin screen shows (read from beside the build).
COPY --from=build /app/package.json /app/package.json
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/apps/api/package.json /app/apps/api/package.json
COPY --from=build /app/apps/api/dist /app/apps/api/dist
COPY --from=build /app/apps/api/node_modules /app/apps/api/node_modules
COPY --from=build /app/apps/web/dist /app/apps/web/dist
COPY --from=build /app/apps/api/openapi /app/apps/api/openapi
COPY --from=build /app/docs/developers /app/docs/developers
COPY --from=build /app/packages/core/package.json /app/packages/core/package.json
COPY --from=build /app/packages/core/dist /app/packages/core/dist
COPY --from=build /app/packages/core/node_modules /app/packages/core/node_modules
COPY --from=build /app/packages/db/package.json /app/packages/db/package.json
COPY --from=build /app/packages/db/dist /app/packages/db/dist
COPY --from=build /app/packages/db/migrations /app/packages/db/migrations
COPY --from=build /app/packages/db/node_modules /app/packages/db/node_modules
COPY --from=build /app/packages/ai/package.json /app/packages/ai/package.json
COPY --from=build /app/packages/ai/dist /app/packages/ai/dist
COPY --from=build /app/packages/ai/node_modules /app/packages/ai/node_modules
COPY --from=build /app/packages/provider-sdk/package.json /app/packages/provider-sdk/package.json
COPY --from=build /app/packages/provider-sdk/dist /app/packages/provider-sdk/dist
COPY --from=build /app/packages/provider-sdk/node_modules /app/packages/provider-sdk/node_modules
COPY --from=build /app/packages/provider-registry/package.json /app/packages/provider-registry/package.json
COPY --from=build /app/packages/provider-registry/dist /app/packages/provider-registry/dist
COPY --from=build /app/packages/provider-registry/node_modules /app/packages/provider-registry/node_modules
COPY --from=build /app/packages/providers/mastodon/package.json /app/packages/providers/mastodon/package.json
COPY --from=build /app/packages/providers/mastodon/dist /app/packages/providers/mastodon/dist
COPY --from=build /app/packages/providers/mastodon/node_modules /app/packages/providers/mastodon/node_modules
COPY --from=build /app/packages/providers/bluesky/package.json /app/packages/providers/bluesky/package.json
COPY --from=build /app/packages/providers/bluesky/dist /app/packages/providers/bluesky/dist
COPY --from=build /app/packages/providers/bluesky/node_modules /app/packages/providers/bluesky/node_modules
COPY --from=build /app/packages/providers/telegram/package.json /app/packages/providers/telegram/package.json
COPY --from=build /app/packages/providers/telegram/dist /app/packages/providers/telegram/dist
COPY --from=build /app/packages/providers/telegram/node_modules /app/packages/providers/telegram/node_modules
COPY --from=build /app/packages/providers/discord/package.json /app/packages/providers/discord/package.json
COPY --from=build /app/packages/providers/discord/dist /app/packages/providers/discord/dist
COPY --from=build /app/packages/providers/discord/node_modules /app/packages/providers/discord/node_modules
COPY --from=build /data /data
COPY --from=build /ledger /ledger

# The debug image, for support only (a release builds it with `--target debug`): the same files on the distroless
# debug variant, which adds a busybox shell. Node 26.15.1 on Debian 13, the debug build of the same distroless source
# commit as the default image below (`node --version` prints v26.15.1 in both); uploaded 2026-12-17T20:55:48Z per the
# registry's tag list. Index digest read 2026-12-26.
FROM gcr.io/distroless/nodejs26-debian13:debug-nonroot@sha256:1c7362037d3f97c9d77c4954e8a4ac527242478237e13190f36244c518ed1f57 AS debug
ARG SHOUTORY_RELEASE_CHANNEL
WORKDIR /app
COPY --from=ffmpeg /usr/local/bin/ffprobe /usr/local/bin/ffprobe
COPY --from=ffmpeg /usr/local/bin/ffmpeg /usr/local/bin/ffmpeg
COPY --from=app /app /app
COPY --from=app --chown=nonroot:nonroot /data /data
COPY --from=app --chown=nonroot:nonroot /ledger /ledger
ENV TZ=UTC
ENV SHOUTORY_RELEASE_CHANNEL=${SHOUTORY_RELEASE_CHANNEL}
ENV SHOUTORY_WEB_ROOT=/app/apps/web/dist/client
ENV SHOUTORY_FFPROBE_PATH=/usr/local/bin/ffprobe
ENV SHOUTORY_FFMPEG_PATH=/usr/local/bin/ffmpeg
ENV NODE_ENV=production
USER nonroot
VOLUME /data
VOLUME /ledger
ENTRYPOINT ["/nodejs/bin/node", "--import", "/app/apps/api/dist/telemetry/preload.js", "/app/apps/api/dist/main.js"]

# Distroless Node 26.15.1 on Debian 13, the nonroot variant, built from distroless source commit
# 31643d7fe6f3df9ba717cfce78a8ed49078f1ef1 and uploaded 2026-12-17T20:55:48Z per the registry's tag list (the image
# config carries no date). Index digest read 2026-12-26.
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661
ARG SHOUTORY_RELEASE_CHANNEL
WORKDIR /app
COPY --from=ffmpeg /usr/local/bin/ffprobe /usr/local/bin/ffprobe
COPY --from=ffmpeg /usr/local/bin/ffmpeg /usr/local/bin/ffmpeg
COPY --from=app /app /app
COPY --from=app --chown=nonroot:nonroot /data /data
COPY --from=app --chown=nonroot:nonroot /ledger /ledger
ENV TZ=UTC
ENV SHOUTORY_RELEASE_CHANNEL=${SHOUTORY_RELEASE_CHANNEL}
ENV SHOUTORY_WEB_ROOT=/app/apps/web/dist/client
ENV SHOUTORY_FFPROBE_PATH=/usr/local/bin/ffprobe
ENV SHOUTORY_FFMPEG_PATH=/usr/local/bin/ffmpeg
ENV NODE_ENV=production
USER nonroot
VOLUME /data
VOLUME /ledger
ENTRYPOINT ["/nodejs/bin/node", "--import", "/app/apps/api/dist/telemetry/preload.js", "/app/apps/api/dist/main.js"]
