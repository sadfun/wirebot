#!/bin/sh
# Prepares the /data volume at each start of the container, behind the fence.
# Everything under /data survives image updates; the rest of the filesystem is
# the image.
set -eu

mkdir -p /data/home /data/workspace /data/usr-local /data/linuxbrew

# Each workspace is a folder in /data/workspace. Up to 0.5 it was the one
# workspace itself: what it holds moves to `default`, once. A mount cannot be
# moved and stays where it is. The mark is written last, so that a move cut
# short goes on at the next start.
default=/data/workspace/default
moved=/data/.wirebot-workspaces
if [ "${WIREBOT_WORKSPACE:-$CODEX_WORKSPACE}" = "$default" ] && [ ! -e "$moved" ]; then
  mkdir -p "$default"
  chown --reference=/data/workspace "$default"
  find /data/workspace -mindepth 1 -maxdepth 1 ! -name default -exec mv -nt "$default" {} + || true
  touch "$moved"
fi

# Links to the skills of an image that kept them in /opt/wirebot; Wirebot makes new ones.
find /data/codex-home/skills /data/claude-home/skills -maxdepth 1 -lname '/opt/wirebot/*' \
  -delete 2>/dev/null || true

if [ "$(id -u)" = "0" ]; then
  if [ ! -e /data/.wirebot-initialized ]; then
    cp -a /wirebot/seed/usr-local/. /data/usr-local/
    cp -a /etc/skel/. /data/home/
    date -u +"%Y-%m-%dT%H:%M:%SZ" > /data/.wirebot-initialized
    chown -R wirebot:wirebot /data
  fi
  chown wirebot:wirebot /data /data/home /data/workspace /data/usr-local /data/linuxbrew
fi
