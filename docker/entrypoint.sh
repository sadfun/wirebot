#!/bin/sh
# Prepares the /data volume and drops to the agent user. Everything under
# /data survives image updates; the rest of the filesystem is the image.
set -eu

mkdir -p /data/home /data/workspace /data/usr-local /data/linuxbrew

# Each workspace is a folder in /data/workspace. Before 0.6.0-beta14 it was the
# one workspace itself: what it holds moves to `default`, by renames alone, and
# links keep the old paths working. A mount stays where it is, with a link to it
# in `default`. The mark is written last, so a move cut short goes on at the next
# start, and the lock keeps a second container on the same volume out of it.
default=/data/workspace/default
moved=/data/.wirebot-workspaces
if [ "${WIREBOT_WORKSPACE:-$CODEX_WORKSPACE}" = "$default" ] && [ ! -e "$moved" ]; then
  (
    flock 9
    [ ! -e "$moved" ] || exit 0
    mkdir -p "$default"
    # Docker makes it root's on the way to a mount in it.
    chown --reference=/data/workspace "$default"
    find /data/workspace -mindepth 1 -maxdepth 1 ! -name default ! -lname 'default/*' -exec sh -c '
      name=${1##*/}
      mv -nT "$1" "$2/$name" || ln -sT "../$name" "$2/$name"' _ {} "$default" \;
    find "$default" -mindepth 1 -maxdepth 1 -exec sh -c '
      old=/data/workspace/${1##*/}
      [ -e "$old" ] || [ -L "$old" ] || ln -sT "default/${1##*/}" "$old"' _ {} \;
    # Claude keeps its sessions and memory by the workspace's path.
    claude=${CLAUDE_CONFIG_DIR:-/data/claude-home}/projects/-data-workspace
    if [ -d "$claude" ] && [ ! -e "$claude-default" ]; then mv "$claude" "$claude-default"; fi
    date -u +"%Y-%m-%dT%H:%M:%SZ" > "$moved"
  ) 9>> /data/.wirebot-workspaces.lock
fi

if [ "$(id -u)" = "0" ]; then
  if [ ! -e /data/.wirebot-initialized ]; then
    cp -a /opt/wirebot/seed/usr-local/. /data/usr-local/
    cp -a /etc/skel/. /data/home/
    date -u +"%Y-%m-%dT%H:%M:%SZ" > /data/.wirebot-initialized
    chown -R wirebot:wirebot /data
  fi
  chown wirebot:wirebot /data /data/home /data/workspace /data/usr-local /data/linuxbrew
  exec setpriv --reuid wirebot --regid wirebot --init-groups /opt/wirebot/bin/wirebot "$@"
fi

exec /opt/wirebot/bin/wirebot "$@"
