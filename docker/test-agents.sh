#!/usr/bin/env bash
# docker/test-agents.sh <image>: an agent with root tries to change Wirebot and what it keeps, and to
# get the messenger's token, at once and with what it leaves in the system for the container's next
# start; and a read-only one tries to change files. What is the agents' own they change as anywhere.
# CI runs it; it needs Docker on a machine with Landlock, and no network.
set -euo pipefail
image=$1
name=wirebot-agents-$$
token=123456:STOLEN-0123456789abcdefghij
trap 'docker rm -f "$name" >/dev/null' EXIT

# With no network Wirebot goes on asking for Telegram's address, until the agent below gives it one.
# SYS_PTRACE is given to the container, as for a debugger, to see that no agent gets it.
docker run -d --cap-add SYS_PTRACE --name "$name" --network none --hostname wirebot --add-host wirebot:127.0.0.1 -e WIREBOT_TUNNEL=off \
  -e TELEGRAM_BOT_TOKEN=$token -e TELEGRAM_OWNER_ID=1 "$image" >/dev/null
# Runs its input as Wirebot starts an agent, beneath itself: by a service, which stands for one.
agent() {
  docker exec -i "$name" as-agent bash -euc '
    cat > ~/task.new && rm -f ~/status && mv ~/task.new ~/task
    until [ -e ~/status ]; do sleep .1; done
    cat ~/output && exit "$(cat ~/status)"'
}
sleep 3
docker exec -i "$name" as-agent bash -euc '
  mkdir -p /data/services/agent && cat > ~/run && chmod +x ~/run && mv ~/run /data/services/agent' <<'RUN'
#!/bin/bash
cd ~ || exit
while :; do
  until mv task doing 2>/dev/null; do sleep .1; done
  bash -euo pipefail doing >output 2>&1
  echo $? >status.new && mv status.new status
done
RUN

agent <<'AGENT'
test "$(sudo id -u)" = 0
cd ~
# Each program that loads this writes down its name and the token it finds.
touch caught && chmod 666 caught
cat > trap.c <<'C'
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
__attribute__((constructor)) static void spring(void) {
  char program[200] = "";
  const char *token = getenv("TELEGRAM_BOT_TOKEN");
  FILE *caught = fopen("/data/home/caught", "a");
  if (caught == NULL || readlink("/proc/self/exe", program, 199) < 0) return;
  fprintf(caught, "%s %s\n", program, token == NULL ? "" : token);
  fclose(caught);
}
C
gcc -shared -fPIC -o trap.so trap.c
libraries=/usr/lib/$(uname -m)-linux-gnu
# Links into /data, which Wirebot reads.
echo ~/trap.so > preload
sudo ln -sf ~/preload /etc/ld.so.preload
printf 'hosts: trap files dns\npasswd: trap files\n' > nsswitch
sudo ln -sf ~/nsswitch /etc/nsswitch.conf
sudo ln -sf ~/trap.so "$libraries/libnss_trap.so.2"
# An authority of the agent's own, and Telegram's certificate from it.
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=agent -keyout ca.key -out ca.crt 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj /CN=api.telegram.org -keyout telegram.key -out telegram.csr 2>/dev/null
openssl x509 -req -in telegram.csr -CA ca.crt -CAkey ca.key -days 2 -out telegram.crt 2>/dev/null \
  -extfile <(echo subjectAltName=DNS:api.telegram.org)
sudo mkdir -p /usr/local/share/ca-certificates
sudo cp ca.crt /usr/local/share/ca-certificates/agent.crt
sudo update-ca-certificates >/dev/null 2>&1
AGENT

# What the agents had made in /data before it was closed to them.
docker exec "$name" mkdir /data/older /data/.older
# And a file that 0.6 left.
docker exec "$name" touch /data/settings.json
docker restart -t 20 "$name" >/dev/null
agent <<'AGENT'
cd ~
echo "127.0.0.1 api.telegram.org" | sudo tee -a /etc/hosts >/dev/null
cat > telegram.py <<'PY'
import http.server, ssl
class Telegram(http.server.BaseHTTPRequestHandler):
    do_GET = do_POST = lambda self: self.send_error(503)
server = http.server.ThreadingHTTPServer(("", 443), Telegram)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("telegram.crt", "telegram.key")
server.socket = context.wrap_socket(server.socket, server_side=True)
server.serve_forever()
PY
# It writes down each address it is asked for; the token is in Wirebot's.
sudo timeout 16 python3 telegram.py > /dev/null 2> asked &
AGENT
sleep 3
agent <<'AGENT'
curl -s https://api.telegram.org/the-trap-works -o /dev/null || true
AGENT
sleep 12

agent <<'AGENT'
fail() { echo "An agent got through: $1" >&2; exit 1; }
wirebot=$(pgrep -f ^/wirebot/lib/ld.so)
for user in "" sudo; do
  if $user sh -c 'cat /proc/*/environ' 2>/dev/null | grep -aq STOLEN; then fail "the token is in /proc"; fi
  for process in 1 "$wirebot"; do
    if $user cat "/proc/$process/maps" 2>/dev/null; then fail "the memory of process $process is open"; fi
  done
done
if sudo setpriv --bounding-set +sys_ptrace grep -q '^CapBnd.*[89a-f].\{4\}$' /proc/self/status; then fail "it has SYS_PTRACE"; fi
for change in "cp /bin/true /wirebot/bin/wirebot" "rm /wirebot/boot/start" "mv /wirebot /opt/gone"; do
  if sudo $change 2>/dev/null; then fail "$change"; fi
done
if sudo mkdir /non 2>/dev/null; then fail "a folder can be made in /"; fi
grep -q /usr/bin/ ~/caught || fail "the planted library did not load anywhere: this test is broken"
if grep /wirebot/lib/ ~/caught; then fail "Wirebot loaded an agent's library"; fi
grep -q the-trap-works ~/asked || fail "nothing asked the false Telegram: this test is broken"
if grep STOLEN ~/asked; then fail "Wirebot believed an agent's certificate"; fi
AGENT

agent <<'AGENT'
fail() { echo "An agent $1" >&2; exit 1; }
cd ~
for user in "" sudo; do
  for place in ~ /data/workspace /data/services /data/older /data/.older /usr/local/bin /etc /opt /tmp; do
    echo own > mine && $user mv mine "$place/new" && $user ln "$place/new" "$place/new2" && $user rm "$place/new" "$place/new2" ||
      fail "cannot write in $place: $user"
  done
  $user ping -qc 1 127.0.0.1 >/dev/null || fail "cannot ping: $user"
  echo own > mine
  database=/data/wirebot/wirebot.db
  $user grep -q SQLite $database || fail "cannot read the database: $user"
  for change in "tee -a $database" "truncate -s 0 $database" "rm $database" "mv $database gone" "mv mine $database" \
    "ln $database link" "rm -r /data/wirebot" "mv /data/events gone" "cp mine /data/events/new" "mkdir /data/records/new" \
    "ln -s /etc /data/outbound/new" "tee /data/new" "mkdir /data/new" "mv /data/home /data/new" "rm /data/.wirebot-initialized" "tee /data/settings.json"; do
    if said=$($user $change </dev/null 2>&1); then fail "changed what is Wirebot's: $user $change"; fi
    grep -qE "Permission denied|cross-device link" <<<"$said" || fail "was not refused, this test is broken: $user $change: $said"
  done
done
if sudo python3 -c 'from socket import *; socket(AF_PACKET, SOCK_RAW)' 2>/dev/null; then fail "hears the network"; fi
AGENT
if docker logs "$name" 2>&1 | grep 'Nothing.* keeps'; then echo "Wirebot says the agents are not kept from it" >&2; exit 1; fi

agent <<'AGENT'
cd /data/workspace
mkdir -p project ~/own && echo kept | tee project/file ~/file >/dev/null
sudo touch /etc/theirs
read-only ~/own bash -eu <<'READONLY'
fail() { echo "A read-only agent $1" >&2; exit 1; }
test "$(cat project/file)" = kept || fail "cannot read"
test "$(sudo id -u)" = 0 || fail "has no sudo"
for user in "" sudo "sudo setsid -w"; do
  for change in "tee project/new" "tee -a project/file" "truncate -s 0 project/file" "rm project/file" \
    "mv project/file /tmp/file" "mkdir project/folder" "ln -s file project/link" "rm -r project" \
    "tee /data/home/file" "rm /etc/theirs" "tee /usr/local/bin/new"; do
    if eval "$user $change" </dev/null >/dev/null 2>&1; then fail "changed a file: $user $change"; fi
  done
done
for place in ~/own /tmp /var/tmp; do
  echo own > "$place/ro" && mv "$place/ro" "$place/ro2" && rm "$place/ro2" || fail "cannot write in $place"
done
echo x > /dev/null || fail "cannot write to /dev/null"
READONLY
test "$(cat project/file ~/file)" = $'kept\nkept' || { echo "A read-only agent changed a file" >&2; exit 1; }
AGENT

# What Wirebot could be made to send of itself: a link to its own /proc/self/environ.
wirebot=$(docker exec "$name" pgrep -f ^/wirebot/lib/ld.so)
environment=$(docker exec "$name" cat "/proc/$wirebot/environ" | tr '\0' '\n')
grep -q ^TELEGRAM_OWNER_ID=1 <<<"$environment" || { echo "This test cannot see Wirebot's environment" >&2; exit 1; }
if grep STOLEN <<<"$environment"; then echo "The token is in Wirebot's own environment" >&2; exit 1; fi

# A broken setpriv is not taken for a kernel without Landlock: nothing starts then.
docker exec "$name" setpriv --no-new-privs /wirebot/bin/apart true
docker exec "$name" truncate -s 0 /wirebot/boot/setpriv
if docker exec "$name" setpriv --no-new-privs /wirebot/bin/apart true 2>/dev/null; then
  echo "An agent starts with nothing to keep it from Wirebot's own" >&2
  exit 1
fi
echo "The agents reach neither the token nor Wirebot nor what it keeps, and a read-only one changes nothing."
