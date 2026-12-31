#!/usr/bin/env bash
# docker/test-isolation.sh <image>: with WIREBOT_ISOLATION=on, the programs of two workspaces try to
# reach each other's files, and to change what both use. CI runs it; it needs Docker on a machine
# with Landlock, and no network.
set -euo pipefail
image=$1
name=wirebot-isolation-$$
trap 'docker rm -f "$name" >/dev/null 2>&1; docker volume rm "$name" >/dev/null' EXIT

# What each workspace runs as a service, beneath Wirebot as an agent is: `own` is its folder, `other`
# the other one's.
probe=$(cat <<'PROBE'
#!/bin/bash
fail() { echo "$1" >>~/failures; }
rm -f ~/failures ~/done
can() { "$@" >/dev/null 2>&1 </dev/null || fail "cannot $*"; }
cannot() { if "$@" >/dev/null 2>&1 </dev/null; then fail "can $*"; fi; }
for folder in workspace home shared codex-home claude-home services; do
  can tee "$own/$folder/mine"
  can rm "$own/$folder/mine"
  cannot tee "$other/$folder/theirs"
  cannot ls "$other/$folder"
done
# Another workspace's rules name the folder of skills: what is there must stay that folder.
can mkdir -p "$own/shared/skills/new" && can rmdir "$own/shared/skills/new"
cannot mv "$own/shared/skills" "$own/shared/moved"
cannot ln -s "$other/workspace" "$own/shared/link"
can cat "$own/events/kept" && cannot tee -a "$own/events/kept"
can ls "$own/attachments" && cannot tee "$own/attachments/new"
cannot ls "$other/attachments"
for file in workspace/file home/.ssh/config events/kept; do
  cannot cat "$other/$file"
  cannot truncate -s 0 "$other/$file"
  cannot mv "$other/$file" "$own/workspace/taken"
  cannot ln "$other/$file" "$own/workspace/taken"
  ln -sf "$other/$file" ~/link && cannot cat ~/link
done
cannot ls /data
for file in /data/workspaces.db /data/wirebot.db; do cannot cat "$file"; done
for path in /usr/local/bin/new /etc/new /tmp/new /var/tmp/new /dev/shm/new /new /home/linuxbrew/new \
  /data/workspaces/new; do cannot tee "$path"; done
# The messengers' APIs for the other's agents, with their tokens.
cannot grep -qsz "^SVDIR=$other/services" /proc/[0-9]*/environ
cannot sudo true
cannot setpriv --reuid=0 true
cannot nsenter --target 1 --mount true
cannot unshare --user --map-root-user true
# What people do need.
can test -w "$TMPDIR"
can tee "$TMPDIR/new"
can python3 -c 'import tempfile; tempfile.NamedTemporaryFile().write(b"x")'
can git -C "$own/workspace" init project
can cat /etc/os-release /wirebot/skills/wirebot-runtime/SKILL.md
can bash -c 'echo x >/dev/null; head -c 1 /dev/urandom'
can test "$(stat -c %a "$TMPDIR")" = 700
touch ~/done
exec sleep infinity
PROBE
)
# A workspace without a bot does not run: made-up ones, as `WorkspaceStore.seal` keeps them under the
# token below.
bots=NqrHNe8_qEau7qIum6g4e-TRjxsY9u_aD9cSha5RRU_AQjQkchFi_jIz00nFr47QU774whQZMorEXwcIVJmcEj7KcvaXkO2IJ8dtVbdRM7BZxkkt213EQnPR9cXnImGLuDqbc2LWiCKq13l12TDcI1erDZHNsg
linked_bots=dvfm9DvTD4y7yrzdq0gHjQdtiRQrRUq8Y1LmVhhdwu5HSPPU3M7kpKEv32WGTTJ0J5ExS_pjewtzUveM9J8hVWvHkCjSqpwRYigB4nfHpcWecVdIb2hns45dU40aUBFqqK5nYta0IXcdbNyTEMXCEg0jZtDYgQ
# Wirebot makes its databases itself, at a first start.
docker run -d --name "$name" --network none -v "$name:/data" -e WIREBOT_TUNNEL=off \
  -e WIREBOT_ISOLATION=on -e TELEGRAM_BOT_TOKEN=123456:STOLEN-0123456789abcdefghij \
  -e TELEGRAM_ALLOWED_USER_IDS=1 "$image" >/dev/null
docker exec "$name" bash -c 'for try in {1..200}; do [ ! -e /data/wirebot.db ] || exit 0; sleep .1; done; exit 1' ||
  { docker logs "$name" >&2; exit 1; }
docker stop "$name" >/dev/null
docker run --rm -i -v "$name:/data" --entrypoint bash "$image" -eu <<PREPARE
mkdir -p /data/{workspace,home/.ssh,services/probe,events} \
  /data/workspaces/other/{workspace,home/.ssh,services/probe,events}
sqlite3 /data/workspaces.db <<'SQL'
insert into workspaces (id, workspace) values
  ('other', '{ "id": "other", "name": "Other", "skills": [], "slot": 1, "bots": ["$bots"] }'),
  ('linked', '{ "id": "linked", "name": "Linked", "skills": [], "slot": 2, "bots": ["$linked_bots"] }');
SQL
cat >/data/probe <<'PROBE'
$probe
PROBE
for place in "/data /data/workspaces/other" "/data/workspaces/other /data"; do
  set -- \$place
  echo kept | tee \$1/workspace/file \$1/home/.ssh/config \$1/events/kept >/dev/null
  { echo '#!/bin/bash'; echo "own=\$1 other=\$2"; cat /data/probe; } >\$1/services/probe/run
  chmod +x \$1/services/probe/run
done
# Links that an agent could have left: Wirebot itself, which reaches everything, must follow neither.
mkdir -p /data/outside /data/workspaces/other/codex-home /data/workspaces/linked
ln -s /data/outside /data/workspaces/other/codex-home/skills
ln -s /data/home /data/workspaces/linked/home
chown -R 1000:1000 /data
PREPARE
docker start "$name" >/dev/null

status=0
for own in /data /data/workspaces/other; do
  if ! docker exec "$name" bash -c "for try in {1..200}; do [ ! -e $own/home/done ] || exit 0; sleep .1; done; exit 1"; then
    echo "The workspace in $own did not run its services" >&2
    docker logs "$name" >&2
    exit 1
  fi
  if docker exec "$name" cat "$own/home/failures" 2>/dev/null | sed "s#^#From $own a program #" >&2; then status=1; fi
done
docker exec "$name" grep -qr kept /data/workspace/file /data/workspaces/other/workspace/file || status=1
if docker exec "$name" bash -c 'ls -A /data/outside | grep -q .'; then
  echo "Wirebot linked skills where a link of an agent's led" >&2
  status=1
fi
# Not `grep -q`: it ends at the first match, and `docker logs`, cut off with lines left to write, then
# fails the pipe although the line is there.
if ! docker logs "$name" 2>&1 | grep "linked/home is behind a link" >/dev/null; then
  echo "A workspace started with a link to another one's home" >&2
  status=1
fi
[ $status = 0 ] || exit 1
echo "Isolated workspaces reach neither each other's files nor what they share."
