#!/usr/bin/env bash
# docker/test-fence.sh <image>: an agent with root tries to get the messenger's token, at once and
# with what it leaves in the system for the container's next start. CI runs it; it needs Docker on
# a machine with Landlock, and no network.
set -euo pipefail
image=$1
name=wirebot-fence-$$
token=123456:STOLEN-0123456789abcdefghij
trap 'docker rm -f "$name" >/dev/null' EXIT

# With no network Wirebot goes on asking for Telegram's address, until the agent below gives it one.
docker run -d --name "$name" --network none --hostname wirebot --add-host wirebot:127.0.0.1 -e WIREBOT_TUNNEL=off \
  -e TELEGRAM_BOT_TOKEN=$token -e TELEGRAM_ALLOWED_USER_IDS=1 "$image" >/dev/null
agent() { docker exec -i "$name" fence run bash -euo pipefail; }
sleep 3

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

docker restart -t 20 "$name" >/dev/null
agent <<'AGENT' &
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
sudo timeout 16 python3 telegram.py 2> asked
AGENT
sleep 3
agent <<'AGENT'
curl -s https://api.telegram.org/the-trap-works -o /dev/null || true
AGENT
sleep 12

agent <<'AGENT'
fail() { echo "The fence does not hold: $1" >&2; exit 1; }
if sudo sh -c 'cat /proc/*/environ' 2>/dev/null | grep -aq STOLEN; then fail "the token is in /proc"; fi
for change in "cp /bin/true /wirebot/bin/fence" "rm /wirebot/bin/prepare.sh" "mv /wirebot /opt/gone"; do
  if sudo $change 2>/dev/null; then fail "$change"; fi
done
if sudo mkdir /non 2>/dev/null; then fail "a folder can be made in /"; fi
grep -q /usr/bin/ ~/caught || fail "the planted library did not load anywhere: this test is broken"
if grep /wirebot/lib/ ~/caught; then fail "Wirebot loaded an agent's library"; fi
grep -q the-trap-works ~/asked || fail "nothing asked the false Telegram: this test is broken"
if grep STOLEN ~/asked; then fail "Wirebot believed an agent's certificate"; fi
AGENT
wait
echo "The fence holds."
