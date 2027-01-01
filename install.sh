#!/bin/sh
# Wirebot installer — https://github.com/sadfun/wirebot
#
#   curl -fsSL https://raw.githubusercontent.com/sadfun/wirebot/main/install.sh | sudo sh
#
# Interactive by default. Pass --yes plus flags (or the matching environment
# variables) for an unattended install: see --help. Safe to re-run; it keeps
# what is already in the install directory's .env, and the version it runs.
set -eu

IMAGE=${WIREBOT_IMAGE:-}
DIR=${WIREBOT_DIR:-/opt/wirebot}
TG_API=${TELEGRAM_API_BASE:-https://api.telegram.org}

# Settings the installer owns in .env. Every other line of an existing .env is
# preserved. Each can also arrive through the environment or a flag.
MANAGED="TELEGRAM_BOT_TOKEN TELEGRAM_OWNER_ID TELEGRAM_ALLOWED_USER_IDS
SLACK_BOT_TOKEN SLACK_APP_TOKEN SLACK_OWNER_ID SLACK_ALLOWED_USER_IDS
DISCORD_BOT_TOKEN DISCORD_OWNER_ID DISCORD_ALLOWED_USER_IDS
PUBLIC_URL CODEX_API_KEY ANTHROPIC_API_KEY"
for key in $MANAGED; do eval "$key=\${$key:-}"; done
# An older .env may have these too. They stay in it, and say who the owner is.
ADMINS="SLACK_ADMIN_USER_IDS DISCORD_ADMIN_USER_IDS"
SLACK_ADMIN_USER_IDS='' DISCORD_ADMIN_USER_IDS=''
# One person's ID, as src/config/env.ts takes it.
TELEGRAM_ID='[1-9][0-9]{0,15}' SLACK_ID='[UW][A-Z0-9]{2,}' DISCORD_ID='[0-9]{15,20}'

# Compose would take it before the name in docker-compose.yml, and so another Wirebot.
unset COMPOSE_PROJECT_NAME

AUTO=0 AUTO_UPDATE=1 CADDY='' SELF_TEST=0
NAME='' PORT='' STEP=0 STEPS=6 DOMAIN='' PROXIED=0 TG_BOT='' SLACK_TEAM='' DISCORD_APP='' DISCORD_APP_ID=''
HTTP_CODE='' HTTP_BODY='' REPLY='' ERR='' SPIN_HINT='' SPIN_QUIET=0
BOLD='' DIM='' RED='' GREEN='' YELLOW='' CYAN='' RESET='' FANCY=0 G_FAIL=x
NL='
'

SLACK_MANIFEST_URL='https://api.slack.com/apps?new_app=1&manifest_json=%7B%22display_information%22%3A%7B%22name%22%3A%22Wirebot%22%2C%22description%22%3A%22Codex%20and%20Claude%20in%20your%20Slack%22%2C%22background_color%22%3A%22%231a1d21%22%7D%2C%22features%22%3A%7B%22app_home%22%3A%7B%22messages_tab_enabled%22%3Atrue%2C%22messages_tab_read_only_enabled%22%3Afalse%7D%2C%22bot_user%22%3A%7B%22display_name%22%3A%22Wirebot%22%2C%22always_online%22%3Atrue%7D%2C%22slash_commands%22%3A%5B%7B%22command%22%3A%22%2Fwirebot%22%2C%22description%22%3A%22New%20chat%2C%20stop%2C%20model%2C%20schedules%2C%20status%22%2C%22usage_hint%22%3A%22new%20%7C%20stop%20%7C%20model%20%7C%20schedules%20%7C%20status%20%7C%20help%22%2C%22should_escape%22%3Afalse%7D%5D%7D%2C%22oauth_config%22%3A%7B%22scopes%22%3A%7B%22bot%22%3A%5B%22app_mentions%3Aread%22%2C%22chat%3Awrite%22%2C%22reactions%3Aread%22%2C%22reactions%3Awrite%22%2C%22im%3Ahistory%22%2C%22channels%3Ahistory%22%2C%22groups%3Ahistory%22%2C%22mpim%3Ahistory%22%2C%22files%3Aread%22%2C%22files%3Awrite%22%2C%22users%3Aread%22%2C%22channels%3Aread%22%2C%22groups%3Aread%22%2C%22commands%22%5D%7D%7D%2C%22settings%22%3A%7B%22event_subscriptions%22%3A%7B%22bot_events%22%3A%5B%22app_mention%22%2C%22message.channels%22%2C%22message.groups%22%2C%22message.im%22%2C%22message.mpim%22%2C%22reaction_added%22%2C%22reaction_removed%22%2C%22channel_id_changed%22%5D%7D%2C%22interactivity%22%3A%7B%22is_enabled%22%3Atrue%7D%2C%22org_deploy_enabled%22%3Afalse%2C%22socket_mode_enabled%22%3Atrue%2C%22token_rotation_enabled%22%3Afalse%7D%7D'
# View Channels, Send Messages, Send Messages in Threads, Create Public Threads,
# Read Message History, Attach Files, Add Reactions: the set docs/discord.md asks for.
DISCORD_PERMISSIONS=309237746752

usage() {
  cat <<'EOF'
Wirebot installer

Usage: install.sh [options]

  -y, --yes                     Unattended: never prompt, take everything from flags/env
      --dir DIR                 Install directory (default /opt/wirebot). Each directory is a
                                Wirebot of its own: /opt/wirebot-work adds one beside the first
      --image IMAGE             Image to run (default: the one this Wirebot has, a beta too, or
                                ghcr.io/sadfun/wirebot:latest for a new one)

Messengers: at least one with --yes. Every flag also reads the environment
variable shown, which keeps secrets out of the process list.
      --telegram-token T        TELEGRAM_BOT_TOKEN
      --telegram-owner-id ID    TELEGRAM_OWNER_ID          (your numeric user ID)
      --slack-bot-token T       SLACK_BOT_TOKEN            (xoxb-…)
      --slack-app-token T       SLACK_APP_TOKEN            (xapp-…)
      --slack-owner-id ID       SLACK_OWNER_ID             (your member ID)
      --discord-token T         DISCORD_BOT_TOKEN
      --discord-owner-id ID     DISCORD_OWNER_ID           (your user ID)

A bot answers its owner alone, until the owner lets others in on the Access page of
the settings, which nobody else can open. To let people in from the start as well,
give their IDs with commas between. Without an owner's ID, the first is the owner:
      --telegram-user-ids IDS   TELEGRAM_ALLOWED_USER_IDS
      --slack-user-ids IDS      SLACK_ALLOWED_USER_IDS     (or * for the whole workspace)
      --discord-user-ids IDS    DISCORD_ALLOWED_USER_IDS

Agents: Codex and Claude use your ChatGPT and Claude plans. Once Wirebot runs,
your first message to the bot signs in the chat's agent; /login codex or
/login claude (in Slack, /wirebot login codex) signs one in any time. API keys
instead of plans:
      --codex-api-key KEY       CODEX_API_KEY
      --anthropic-api-key KEY   ANTHROPIC_API_KEY

Web app:
      --public-url URL          PUBLIC_URL, e.g. https://bot.example.com
      --caddy, --no-caddy       Run Caddy next to Wirebot for automatic HTTPS
                                (asked interactively; off by default with --yes)

      --no-auto-update          Do not install the systemd auto-updater
  -h, --help                    Show this help
EOF
}

# ── Output ───────────────────────────────────────────────────────────────────

setup_ui() {
  if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then
    BOLD=$(printf '\033[1m') DIM=$(printf '\033[2m') RED=$(printf '\033[31m')
    GREEN=$(printf '\033[32m') YELLOW=$(printf '\033[33m') CYAN=$(printf '\033[36m')
    RESET=$(printf '\033[0m') FANCY=1
  fi
  case ${LC_ALL:-${LC_CTYPE:-${LANG:-}}} in
    *[Uu][Tt][Ff]8* | *[Uu][Tt][Ff]-8*)
      G_OK='✔' G_FAIL='✖' G_WARN='▲' G_INFO='›' G_FULL='━' G_EMPTY='─'
      FRAMES='⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏'
      ;;
    *)
      G_OK='ok' G_FAIL='x' G_WARN='!' G_INFO='>' G_FULL='#' G_EMPTY='-'
      FRAMES='| / - \'
      ;;
  esac
}

say() { printf '  %s\n' "$*"; }
info() { printf '  %s%s%s %s\n' "$DIM" "$G_INFO" "$RESET" "$*"; }
ok() { printf '  %s%s%s %s\n' "$GREEN" "$G_OK" "$RESET" "$*"; }
warn() { printf '  %s%s %s%s\n' "$YELLOW" "$G_WARN" "$*" "$RESET"; }
link() { printf '    %s%s%s\n' "$CYAN" "$*" "$RESET"; }
die() {
  printf '\n  %s%s %s%s\n\n' "$RED" "$G_FAIL" "$*" "$RESET" >&2
  exit 1
}

# bar DONE TOTAL WIDTH
bar() {
  bar_fill=$(($1 * $3 / $2)) bar_i=0 bar_out=$GREEN
  while [ "$bar_i" -lt "$3" ]; do
    [ "$bar_i" -ne "$bar_fill" ] || bar_out=$bar_out$RESET$DIM
    if [ "$bar_i" -lt "$bar_fill" ]; then bar_out=$bar_out$G_FULL; else bar_out=$bar_out$G_EMPTY; fi
    bar_i=$((bar_i + 1))
  done
  printf '%s%s' "$bar_out" "$RESET"
}

step() {
  STEP=$((STEP + 1))
  printf '\n  %s  %s%s/%s%s  %s%s%s\n\n' "$(bar "$STEP" "$STEPS" 21)" "$DIM" "$STEP" "$STEPS" "$RESET" \
    "$BOLD" "$1" "$RESET"
}

banner() {
  printf '\n  %s%sWirebot%s  Codex and Claude in your messenger\n' "$BOLD" "$CYAN" "$RESET"
  printf '  %sThis wizard installs Wirebot into %s and takes about five minutes.%s\n' "$DIM" "$DIR" "$RESET"
}

# spin LABEL CMD… runs CMD behind a spinner. Its output lands in $LOG and is
# shown only when it fails. SPIN_HINT names a function that renders extra
# progress from $LOG; SPIN_QUIET=1 leaves no line behind.
spin() {
  spin_label=$1
  shift
  : >"$LOG"
  if [ "$FANCY" != 1 ]; then
    [ "$SPIN_QUIET" = 1 ] || info "$spin_label…"
    "$@" >"$LOG" 2>&1 || {
      sed 's/^/    /' "$LOG" >&2
      return 1
    }
    return 0
  fi
  "$@" >"$LOG" 2>&1 &
  spin_pid=$!
  # shellcheck disable=SC2086
  set -- $FRAMES
  spin_ticks=0
  printf '\033[?25l'
  while kill -0 "$spin_pid" 2>/dev/null; do
    spin_frame=$1
    shift
    set -- "$@" "$spin_frame"
    spin_hint=''
    [ -z "$SPIN_HINT" ] || spin_hint=$($SPIN_HINT)
    printf '\r\033[K  %s%s%s %s %s %s%ss%s' "$CYAN" "$spin_frame" "$RESET" "$spin_label" "$spin_hint" \
      "$DIM" "$((spin_ticks / 10))" "$RESET"
    sleep 0.1 2>/dev/null || sleep 1
    spin_ticks=$((spin_ticks + 1))
  done
  spin_rc=0
  wait "$spin_pid" || spin_rc=$?
  spin_pid=''
  printf '\r\033[K\033[?25h'
  if [ "$spin_rc" -ne 0 ]; then
    printf '  %s%s %s%s\n' "$RED" "$G_FAIL" "$spin_label" "$RESET"
    tail -n 25 "$LOG" | sed 's/^/    /' >&2
    return "$spin_rc"
  fi
  [ "$SPIN_QUIET" = 1 ] || ok "$spin_label"
}

pull_hint() {
  pull_total=$(grep -c -E ': (Pulling fs layer|Already exists)' "$LOG" || true)
  pull_done=$(grep -c -E ': (Pull complete|Already exists)' "$LOG" || true)
  [ "${pull_total:-0}" -gt 0 ] || return 0
  printf '%s %s/%s layers' "$(bar "$pull_done" "$pull_total" 16)" "$pull_done" "$pull_total"
}

cleanup() {
  [ -z "${spin_pid:-}" ] || kill "$spin_pid" 2>/dev/null || true
  [ "${FANCY:-0}" != 1 ] || printf '\033[?25h'
  { stty echo </dev/tty; } 2>/dev/null || true
  [ -z "${TMP:-}" ] || rm -rf "$TMP"
}

# ── Prompts (always on /dev/tty: stdin is the script when piped from curl) ───

ask() { # ask QUESTION [DEFAULT] → REPLY
  printf '  %s?%s %s%s ' "$CYAN" "$RESET" "$1" "${2:+ ${DIM}[$2]$RESET}"
  IFS='' read -r REPLY </dev/tty || die "No terminal to ask on. Use --yes with flags; see --help."
  REPLY=$(printf '%s' "$REPLY" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  [ -n "$REPLY" ] || REPLY=${2:-}
}

ask_id() { # ask_id QUESTION EXAMPLE ID-PATTERN → REPLY
  while :; do
    ask "$1"
    REPLY=$(ids "$REPLY")
    ! matches "$REPLY" "^$3$" || return 0
    warn "That should be one ID, like $2."
  done
}

ask_secret() { # input stays hidden; validation against the API is the feedback
  printf '  %s?%s %s %s(hidden)%s ' "$CYAN" "$RESET" "$1" "$DIM" "$RESET"
  { stty -echo </dev/tty; } 2>/dev/null || true
  IFS='' read -r REPLY </dev/tty || REPLY=''
  { stty echo </dev/tty; } 2>/dev/null || true
  printf '\n'
  REPLY=$(printf '%s' "$REPLY" | tr -d '[:space:]')
}

confirm() { # confirm QUESTION Y|N. With --yes the default answers.
  if [ "$AUTO" = 1 ]; then
    [ "$2" = Y ]
    return
  fi
  if [ "$2" = Y ]; then ask "$1 ${DIM}[Y/n]$RESET"; else ask "$1 ${DIM}[y/N]$RESET"; fi
  case ${REPLY:-$2} in
    [Yy]*) return 0 ;;
    *) return 1 ;;
  esac
}

# A problem with a supplied value: fatal when unattended, otherwise ask again.
retry() {
  [ "$AUTO" != 1 ] || die "$1"
  warn "$1"
}

# ── HTTP + the little JSON we need ───────────────────────────────────────────

# call URL [HEADER] [POST-DATA] → HTTP_CODE, HTTP_BODY. The URL and header go
# through a curl config on stdin so tokens never appear in the process list.
http() {
  {
    printf 'url = "%s"\n' "$1"
    [ -z "${2:-}" ] || printf 'header = "%s"\n' "$2"
    [ "$#" -lt 3 ] || printf 'data = "%s"\n' "$3"
  } | curl -sS -K - --max-time 25 -w '\n%{http_code}' 2>/dev/null || printf '\n000'
}
parse_response() {
  HTTP_CODE=${1##*"$NL"}
  HTTP_BODY=${1%"$NL"*}
}
call() { parse_response "$(http "$@")"; }

# ponytail: regex scraping, not a JSON parser. Enough for the flat, known API
# replies read here (first occurrence of a scalar key). Reach for jq if this
# ever needs nested lookups.
json_str() { printf '%s' "${2-$HTTP_BODY}" | grep -o "\"$1\" *: *\"[^\"]*\"" | head -n 1 | sed 's/^[^:]*: *"//; s/"$//'; }
json_num() { printf '%s' "${2-$HTTP_BODY}" | grep -o "\"$1\" *: *[0-9][0-9]*" | head -n 1 | sed 's/.*: *//'; }
json_true() { printf '%s' "${2-$HTTP_BODY}" | grep -q "\"$1\" *: *true"; }

# Tokens end up in a curl config and in .env, so refuse anything a real token
# never contains.
token_shaped() {
  case $1 in
    '' | *[!A-Za-z0-9._:-]*) return 1 ;;
  esac
}
matches() { printf '%s' "$1" | grep -Eq "$2"; }
strip_spaces() { printf '%s' "$1" | tr -d '[:space:]'; }
# ids LIST → the same IDs as the program reads them: capital, and with no zeros before a number
ids() {
  printf '%s' "$1" | tr 'a-z' 'A-Z' | tr -s '[:space:]' ' ' |
    sed 's/ *, */,/g; s/^ //; s/ $//; s/^0*\([1-9]\)/\1/; s/,0*\([1-9]\)/,\1/g'
}

# ── Steps ────────────────────────────────────────────────────────────────────

parse_args() {
  while [ $# -gt 0 ]; do
    case $1 in
      --*=*)
        arg_name=${1%%=*} arg_value=${1#*=}
        shift
        set -- "$arg_name" "$arg_value" "$@"
        ;;
    esac
    case $1 in
      -y | --yes | --non-interactive) AUTO=1 ;;
      --no-auto-update) AUTO_UPDATE=0 ;;
      --caddy) CADDY=1 ;;
      --no-caddy) CADDY=0 ;;
      --self-test) SELF_TEST=1 ;;
      -h | --help)
        usage
        exit 0
        ;;
      --dir | --image | --public-url | --codex-api-key | --anthropic-api-key | --telegram-token | \
        --telegram-owner-id | --telegram-user-ids | --slack-bot-token | --slack-app-token | \
        --slack-owner-id | --slack-user-ids | --discord-token | --discord-owner-id | --discord-user-ids)
        [ $# -ge 2 ] || die "$1 needs a value."
        # shellcheck disable=SC2034 # the API keys reach .env through $MANAGED
        case $1 in
          --dir) DIR=$2 ;;
          --image) IMAGE=$2 ;;
          --public-url) PUBLIC_URL=$2 ;;
          --codex-api-key) CODEX_API_KEY=$2 ;;
          --anthropic-api-key) ANTHROPIC_API_KEY=$2 ;;
          --telegram-token) TELEGRAM_BOT_TOKEN=$2 ;;
          --telegram-owner-id) TELEGRAM_OWNER_ID=$2 ;;
          --telegram-user-ids) TELEGRAM_ALLOWED_USER_IDS=$2 ;;
          --slack-bot-token) SLACK_BOT_TOKEN=$2 ;;
          --slack-app-token) SLACK_APP_TOKEN=$2 ;;
          --slack-owner-id) SLACK_OWNER_ID=$2 ;;
          --slack-user-ids) SLACK_ALLOWED_USER_IDS=$2 ;;
          --discord-token) DISCORD_BOT_TOKEN=$2 ;;
          --discord-owner-id) DISCORD_OWNER_ID=$2 ;;
          --discord-user-ids) DISCORD_ALLOWED_USER_IDS=$2 ;;
        esac
        shift
        ;;
      *) die "Unknown option: $1 (see --help)" ;;
    esac
    shift
  done
}

preflight() {
  [ "$(uname -s)" = Linux ] ||
    die "This installer targets Linux servers. Elsewhere, follow \"Run with Docker manually\" in the README."
  case $(uname -m) in
    x86_64 | amd64 | aarch64 | arm64) ;;
    *) die "Wirebot images are built for x86_64 and arm64; this machine is $(uname -m)." ;;
  esac
  [ "$(id -u)" = 0 ] || die "Run as root, for example: curl -fsSL … | sudo sh"
  command -v curl >/dev/null 2>&1 || die "curl is required. Install it and run again."
  [ "$AUTO" = 1 ] || (: </dev/tty) 2>/dev/null ||
    die "No terminal to ask questions on. Use --yes with flags; see --help."
}

ensure_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    info "Docker is not installed."
    confirm "Install the latest Docker Engine with Docker's official script (get.docker.com)?" Y ||
      die "Docker is required. Install it and run again."
    curl -fsSL https://get.docker.com -o "$TMP/get-docker.sh" || die "Could not download get.docker.com."
    spin "Installing Docker" sh "$TMP/get-docker.sh" || die "Docker installation failed."
  fi
  if ! docker info >/dev/null 2>&1; then
    [ ! -d /run/systemd/system ] || spin "Starting Docker" systemctl enable --now docker || true
    docker info >/dev/null 2>&1 || die "Docker is installed but its daemon is not reachable. Start it and run again."
  fi
  if ! docker compose version >/dev/null 2>&1; then
    command -v apt-get >/dev/null 2>&1 ||
      die "The Docker Compose plugin is missing. Install docker-compose-plugin and run again."
    spin "Installing the Docker Compose plugin" sh -c \
      'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && { apt-get install -y -qq docker-compose-plugin || apt-get install -y -qq docker-compose-v2; }' ||
      die "Could not install the Docker Compose plugin. Install docker-compose-plugin and run again."
  fi
  ok "Docker $(docker version -f '{{.Server.Version}}') with Compose $(docker compose version --short)"
}

# dotenv VALUE → as Docker Compose reads it from .env: with no comment after it, nor quotes around it
dotenv() {
  printf '%s' "$1" | sed "s/^\([\"']\)\(.*\)\1[[:space:]]*\(#.*\)\{0,1\}\$/\2/; t
    s/ #.*//; s/[[:space:]]*\$//"
}

load_env() {
  [ -s .env ] || return 0
  env_owner=''
  while IFS='=' read -r env_key env_value || [ -n "$env_key" ]; do
    case " $(echo $MANAGED $ADMINS) " in
      *" $env_key "*)
        env_value=$(dotenv "$env_value")
        case $env_key in
          *_OWNER_ID) env_owner=$env_value ;;
          # The owner alone in the list is what settled put there, for whoever was the owner then.
          *_ALLOWED_USER_IDS) [ "$env_value" != "$env_owner" ] || continue ;;
        esac
        eval "env_current=\$$env_key"
        [ -n "$env_current" ] || eval "$env_key=\$env_value"
        ;;
    esac
  done <.env
  info "Found an existing .env; keeping its settings unless you change them."
}

write_env() {
  (
    umask 077
    {
      [ ! -f .env ] || grep -v -E "^($(echo $MANAGED | tr ' ' '|'))=" .env || true
      for key in $MANAGED; do
        eval "env_value=\$$key"
        [ -z "$env_value" ] || printf '%s=%s\n' "$key" "$env_value"
      done
    } >.env.new
  )
  mv .env.new .env
}

# name_for DIR → what Docker and systemd know this Wirebot by
name_for() {
  name_dir=$(basename "$1" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9\n' '-')
  case $name_dir in
    wirebot*) printf '%s' "$name_dir" ;;
    *) printf 'wirebot-%s' "$name_dir" ;;
  esac
}
compose_image() { # Wirebot's, which may have other services beside it
  sed -n "/^  wirebot:/,/^  [^ #]/s/^ *image: *[\"']\{0,1\}\([^\"' ]*\).*/\1/p" "$1" | head -n 1
}
# The image docker-compose.yml names, with any variable in it as Docker Compose resolves it.
image_here() {
  image_named=$(compose_image docker-compose.yml 2>/dev/null)
  case $image_named in
    *'$'*)
      image_found=$(docker compose -f docker-compose.yml config wirebot 2>/dev/null | compose_image /dev/stdin)
      # Where a variable has no value, Compose leaves a gap in the name.
      matches "$image_found" '^[A-Za-z0-9][A-Za-z0-9._-]*([/:@][A-Za-z0-9_][A-Za-z0-9._-]*)*$' ||
        die "docker-compose.yml names the image as $image_named, which Docker Compose cannot resolve here. Run this again with --image and the image to run: docker ps shows the one that runs now."
      image_named=$image_found
      ;;
  esac
  printf '%s' "$image_named"
}
compose_name() { sed -n 's/^name: *//p' "$1" | head -n 1; }
compose_port() { # the host's, however the line is written
  sed -n "s/^ *- *[\"']\{0,1\}\([0-9.]*:\)\{0,1\}\([0-9][0-9]*\):8787\([\"'/ ].*\)\{0,1\}$/\2/p" "$1" | head -n 1
}

# The first port from 8787 that nobody listens on (curl exits with 7) and no container has, stopped ones too.
free_port() {
  port_taken=" $(docker ps -aq | xargs docker inspect -f \
    '{{range .HostConfig.PortBindings}}{{range .}}{{.HostPort}} {{end}}{{end}}' 2>/dev/null | tr '\n' ' ')"
  port=8787
  while [ "$port" -lt 8887 ]; do
    port_rc=0
    curl -s --noproxy '*' -o /dev/null --max-time 2 "http://127.0.0.1:$port" || port_rc=$?
    case $port_taken in *" $port "*) port_rc=taken ;; esac
    [ "$port_rc" != 7 ] || {
      echo "$port"
      return
    }
    port=$((port + 1))
  done
  return 1
}

# Another directory with a Wirebot of this name: by its containers, or by its updater when it has none.
namesake() {
  {
    docker ps -a --filter "label=com.docker.compose.project=$NAME" \
      --format '{{.Label "com.docker.compose.project.working_dir"}}'
    sed -n 's#^ExecStart=/bin/sh \(.*\)/updater\.sh$#\1#p' "/etc/systemd/system/$NAME-updater.service" 2>/dev/null || true
  } | while read -r name_dir; do
    name_dir=$(cd "$name_dir" 2>/dev/null && pwd -P) || continue
    name_there=$(compose_name "$name_dir/docker-compose.yml" 2>/dev/null)
    [ "$name_dir" = "$DIR" ] || [ "${name_there:-$NAME}" != "$NAME" ] || echo "$name_dir"
  done | head -n 1
}

# A Wirebot that is here keeps its name, which its data goes by, its port, and its version, as an
# older one does not find what a newer one keeps.
identify() {
  if grep -q '^# Managed by the Wirebot installer' docker-compose.yml 2>/dev/null; then
    NAME=$(compose_name docker-compose.yml)
  fi
  [ -n "$NAME" ] || NAME=$(name_for "$DIR")
  name_taken=$(namesake)
  [ -z "$name_taken" ] ||
    die "$name_taken already has a Wirebot named $NAME. For one more, pass --dir with another name, like /opt/wirebot-work. If both have a docker-compose.yml, give one of them another name: there."
  PORT=$(compose_port docker-compose.yml 2>/dev/null)
  [ -n "$PORT" ] || PORT=$(free_port) || die "No port from 8787 to 8886 is free for the web app."
  [ -n "$IMAGE" ] || IMAGE=$(image_here) || exit 1
  [ -n "$IMAGE" ] || IMAGE=ghcr.io/sadfun/wirebot:latest
}

write_compose() {
  {
    cat <<EOF
# Managed by the Wirebot installer: re-running it rewrites this file, but for the name, image and port.
name: $NAME
services:
  wirebot:
    image: $IMAGE
    restart: unless-stopped
    env_file: .env
    volumes:
      - wirebot-data:/data
    ports:
      # Local only: for a reverse proxy or tunnel on this host.
      - "127.0.0.1:$PORT:8787"
EOF
    [ "$CADDY" != 1 ] || cat <<EOF
  caddy:
    image: caddy:2
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
      - "443:443/udp"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
EOF
    printf 'volumes:\n  wirebot-data:\n'
    [ "$CADDY" != 1 ] || printf '  caddy-data:\n'
  } >docker-compose.yml
}

prepare_dir() {
  mkdir -p "$DIR"
  cd "$DIR"
  DIR=$(pwd -P)
  identify
  load_env
  if [ -f docker-compose.yml ]; then
    if grep -q '^# Managed by the Wirebot installer' docker-compose.yml; then
      # Remember a previous Caddy choice so a re-run does not ask again.
      [ -n "$CADDY" ] || ! grep -q '^  caddy:' docker-compose.yml || CADDY=1
    else
      cp -p docker-compose.yml docker-compose.yml.bak
      warn "Your own docker-compose.yml was saved as docker-compose.yml.bak."
    fi
  fi
  [ -f .env ] || (umask 077 && : >.env)
  # The first compose file has no Caddy: the domain is not known until step 5.
  caddy_choice=$CADDY
  CADDY=0
  write_compose
  CADDY=$caddy_choice
}

pull_image() {
  SPIN_HINT=pull_hint
  spin "Downloading $IMAGE" docker pull "$IMAGE" ||
    docker image inspect "$IMAGE" >/dev/null 2>&1 || die "Could not pull $IMAGE."
  SPIN_HINT=''
}

# ── Who may use the bots ─────────────────────────────────────────────────────

# owner_of ALLOWED ADMINS → whom the program takes for the owner where nobody is named (accessOf in
# src/config/env.ts): the first of those let in, or where there were admins, the first let in of these.
owner_of() {
  [ "${2:-$1}" != '*' ] || return 0
  for owner_id in $(printf '%s' "${2:-$1}" | tr ',' ' '); do
    case ",$1," in
      *",$owner_id,"* | ',*,')
        printf '%s' "$owner_id"
        return
        ;;
    esac
  done
}

# people MESSENGER EXAMPLE ID-PATTERN [ADMINS]: checks the owner and those let in. Where nobody is
# named as the owner, it is whom the program takes for it, if the person at the terminal agrees.
people() {
  people_key=$(printf '%s' "$1" | tr 'a-z' 'A-Z')
  eval "people_owner=\$${people_key}_OWNER_ID people_in=\$${people_key}_ALLOWED_USER_IDS"
  people_owner=$(ids "$people_owner") people_in=$(ids "$people_in") people_admins=$(ids "${4:-}")
  [ "$1$people_in" = 'Slack*' ] || [ -z "$people_in" ] || matches "$people_in" "^$3(,$3)*$" ||
    die "${people_key}_ALLOWED_USER_IDS should be IDs like $2, with commas between them, but is: $people_in"
  [ -z "$people_admins" ] || matches "$people_admins" "^$3(,$3)*$" ||
    die "${people_key}_ADMIN_USER_IDS should be IDs like $2, with commas between them, but is: $people_admins"
  if [ -n "$people_owner" ]; then
    matches "$people_owner" "^$3$" || {
      retry "${people_key}_OWNER_ID should be one ID, like $2, but is: $people_owner"
      people_owner=''
    }
  else
    people_owner=$(owner_of "$people_in" "$people_admins")
    people_from=${people_key}_ALLOWED_USER_IDS
    [ -z "$people_admins" ] || people_from=${people_key}_ADMIN_USER_IDS
    if [ -z "$people_owner" ]; then
      :
    elif [ "$AUTO" != 1 ] && matches "${people_admins:-$people_in}" ,; then
      say "$1 has no owner yet, the one person who reaches the settings and lets others in."
      confirm "By $people_from it is ${BOLD}$people_owner$RESET. That's you?" Y || people_owner=''
    else
      warn "Nobody was named as the owner in $1, so it is $people_owner, from $people_from."
      say "  Only the owner reaches the settings. If that is not you, run this again with"
      say "  ${BOLD}$(owner_flag "$1")$RESET and your own ID."
    fi
  fi
  eval "${people_key}_OWNER_ID=\$people_owner ${people_key}_ALLOWED_USER_IDS=\$people_in"
}
owner_flag() { printf '%s-owner-id' "--$(printf '%s' "$1" | tr 'A-Z' 'a-z')"; }

# settled MESSENGER: says whom the bot answers, and puts the owner in the list of those let in.
settled() {
  people_key=$(printf '%s' "$1" | tr 'a-z' 'A-Z')
  eval "people_owner=\$${people_key}_OWNER_ID people_in=\$${people_key}_ALLOWED_USER_IDS"
  if [ -n "$people_owner" ]; then
    ok "The owner in $1 is $people_owner"
  else
    warn "Nobody is the owner in $1, so nobody can open Wirebot's settings from there."
    say "  Run this again with ${BOLD}$(owner_flag "$1")$RESET and your own ID."
  fi
  case $people_in in
    '' | "$people_owner") ;;
    '*') info "SLACK_ALLOWED_USER_IDS lets in every member of the workspace" ;;
    *) info "${people_key}_ALLOWED_USER_IDS lets in $people_in" ;;
  esac
  # ponytail: images before 0.7.0-beta4, as `latest` still is, know only the list, and do not start
  # without it. The owner's own ID there changes nothing for a newer one.
  case ",$people_in," in
    ',*,' | *",$people_owner,"*) ;;
    *) [ -z "$people_owner" ] || eval "${people_key}_ALLOWED_USER_IDS=\$people_owner\${people_in:+,\$people_in}" ;;
  esac
}

# ── Messengers ───────────────────────────────────────────────────────────────

check_telegram() {
  token_shaped "$TELEGRAM_BOT_TOKEN" || {
    ERR="That does not look like a bot token. Copy it exactly from BotFather."
    return 1
  }
  call "$TG_API/bot$TELEGRAM_BOT_TOKEN/getMe"
  case $HTTP_CODE in
    200) ;;
    401 | 404) # 401 for revoked tokens, 404 for malformed ones
      ERR="Telegram rejected this token. Copy it exactly from BotFather."
      return 1
      ;;
    *)
      ERR="Telegram is unreachable (HTTP $HTTP_CODE). Try again."
      return 1
      ;;
  esac
  TG_BOT=$(json_str username)
  [ -n "$TG_BOT" ] || {
    ERR="Telegram sent an unexpected reply. Try again."
    return 1
  }
}

# Learns the owner's numeric ID without asking for it, if it can: the owner messages
# the bot and we read it from getUpdates. One update at a time keeps the
# scraping honest.
detect_telegram_owner() {
  call "$TG_API/bot$TELEGRAM_BOT_TOKEN/deleteWebhook?drop_pending_updates=true"
  printf '\n'
  say "The bot answers you alone, until you let others in. Open this link and press ${BOLD}Start$RESET"
  say "(or send any message if you have chatted with it before):"
  link "https://t.me/$TG_BOT?start=wirebot"
  printf '\n'
  tg_offset=0 tg_polls=0
  while [ "$tg_polls" -lt 36 ]; do # 36 long polls of 5 s: three minutes
    tg_polls=$((tg_polls + 1))
    SPIN_QUIET=1
    spin "Waiting for a message from you" http \
      "$TG_API/bot$TELEGRAM_BOT_TOKEN/getUpdates?timeout=5&limit=1&offset=$tg_offset&allowed_updates=%5B%22message%22%5D" || true
    SPIN_QUIET=0
    parse_response "$(cat "$LOG")"
    [ "$HTTP_CODE" != 409 ] || die "Another program is already reading this bot's messages. Stop it (a running Wirebot?) and run again."
    tg_update=$(json_num update_id)
    [ -n "$tg_update" ] || continue
    tg_from=$(printf '%s' "$HTTP_BODY" | grep -o '"from":{[^}]*}' | head -n 1)
    tg_id=$(json_num id "$tg_from")
    if [ -n "$tg_id" ] && ! json_true is_bot "$tg_from" &&
      printf '%s' "$HTTP_BODY" | grep -q '"chat":{[^}]*"type":"private"'; then
      tg_name=$(json_str username "$tg_from")
      if [ -n "$tg_name" ]; then tg_name="@$tg_name"; else tg_name=$(json_str first_name "$tg_from"); fi
      if confirm "We found ${BOLD}${tg_name:-someone}$RESET (ID $tg_id). That's you?" Y; then
        # The update stays unconfirmed on purpose: Wirebot receives this very
        # message on its first start and greets you.
        TELEGRAM_OWNER_ID=$tg_id
        return
      fi
    fi
    tg_offset=$((tg_update + 1))
  done
  warn "No message arrived."
}

setup_telegram() {
  [ "$AUTO" != 1 ] || [ -n "$TELEGRAM_OWNER_ID$TELEGRAM_ALLOWED_USER_IDS" ] ||
    die "Telegram needs --telegram-token and --telegram-owner-id together when using --yes."
  if [ -z "$TELEGRAM_BOT_TOKEN" ]; then
    say "1. Open ${BOLD}@BotFather$RESET in Telegram: ${CYAN}https://t.me/BotFather$RESET"
    say "2. Send ${BOLD}/newbot$RESET, pick a name and a username."
    say "3. Copy the token it gives you."
    printf '\n'
  fi
  while :; do
    if [ -z "$TELEGRAM_BOT_TOKEN" ]; then
      ask_secret "Bot token from @BotFather"
      TELEGRAM_BOT_TOKEN=$REPLY
    fi
    ! check_telegram || break
    retry "$ERR"
    TELEGRAM_BOT_TOKEN=''
  done
  ok "Connected to @$TG_BOT"
  people Telegram 123456789 "$TELEGRAM_ID"
  # Where people are let in already, a Wirebot may run, and it alone can read the bot's messages.
  [ -n "$TELEGRAM_OWNER_ID$TELEGRAM_ALLOWED_USER_IDS" ] || detect_telegram_owner
  [ -n "$TELEGRAM_OWNER_ID" ] || {
    ask_id "Your numeric Telegram user ID (@userinfobot tells you)" 123456789 "$TELEGRAM_ID"
    TELEGRAM_OWNER_ID=$REPLY
  }
  settled Telegram
}

check_slack_app() {
  case $SLACK_APP_TOKEN in
    xapp-*) token_shaped "$SLACK_APP_TOKEN" ;;
    *) false ;;
  esac || {
    ERR="App-level tokens start with xapp-"
    return 1
  }
  call https://slack.com/api/apps.connections.open "Authorization: Bearer $SLACK_APP_TOKEN" ""
  [ "$HTTP_CODE" = 200 ] || {
    ERR="Slack is unreachable (HTTP $HTTP_CODE). Try again."
    return 1
  }
  json_true ok || {
    ERR="Slack rejected this app token ($(json_str error)). It must be an app-level token (xapp-…) with connections:write."
    return 1
  }
}

check_slack_bot() {
  token_shaped "$SLACK_BOT_TOKEN" || {
    ERR="That does not look like a Slack token."
    return 1
  }
  call https://slack.com/api/auth.test "Authorization: Bearer $SLACK_BOT_TOKEN" ""
  [ "$HTTP_CODE" = 200 ] || {
    ERR="Slack is unreachable (HTTP $HTTP_CODE). Try again."
    return 1
  }
  # A user token passes auth.test too, but carries no bot_id.
  json_true ok && [ -n "$(json_str bot_id)" ] || {
    ERR="Slack rejected this bot token ($(json_str error)). Copy the Bot User OAuth Token (xoxb-…)."
    return 1
  }
  SLACK_TEAM=$(json_str team)
}

check_slack_member() { # one member ID must be a live human in this workspace
  call "https://slack.com/api/users.info?user=$1" "Authorization: Bearer $SLACK_BOT_TOKEN"
  json_true ok && ! json_true is_bot && ! json_true deleted
}

setup_slack() {
  [ "$AUTO" != 1 ] || { [ -n "$SLACK_BOT_TOKEN" ] && [ -n "$SLACK_APP_TOKEN" ] && [ -n "$SLACK_OWNER_ID$SLACK_ALLOWED_USER_IDS" ]; } ||
    die "Slack needs --slack-bot-token, --slack-app-token and --slack-owner-id together when using --yes."
  if [ -z "$SLACK_APP_TOKEN" ] || [ -z "$SLACK_BOT_TOKEN" ]; then
    say "${BOLD}Create the Slack app.$RESET Everything is pre-filled: pick your workspace and click Create."
    link "$SLACK_MANIFEST_URL"
    printf '\n'
  fi
  if [ -z "$SLACK_APP_TOKEN" ]; then
    say "${BOLD}App token.$RESET On the Basic Information page, scroll to App-Level Tokens >"
    say "Generate Token and Scopes, add ${BOLD}connections:write$RESET, and Generate."
  fi
  while :; do
    if [ -z "$SLACK_APP_TOKEN" ]; then
      ask_secret "App-level token (xapp-…)"
      SLACK_APP_TOKEN=$REPLY
    fi
    ! check_slack_app || break
    retry "$ERR"
    SLACK_APP_TOKEN=''
  done
  ok "App token works"
  if [ -z "$SLACK_BOT_TOKEN" ]; then
    printf '\n'
    say "${BOLD}Bot token.$RESET In the sidebar open OAuth & Permissions > Install to Workspace > Allow,"
    say "then copy the ${BOLD}Bot User OAuth Token$RESET."
  fi
  while :; do
    if [ -z "$SLACK_BOT_TOKEN" ]; then
      ask_secret "Bot User OAuth Token (xoxb-…)"
      SLACK_BOT_TOKEN=$REPLY
    fi
    ! check_slack_bot || break
    retry "$ERR"
    SLACK_BOT_TOKEN=''
  done
  ok "Connected to the $SLACK_TEAM workspace"
  people Slack U0123ABCDEF "$SLACK_ID" "$SLACK_ADMIN_USER_IDS"
  if [ -z "$SLACK_OWNER_ID" ] && [ "$AUTO" != 1 ]; then
    printf '\n'
    say "${BOLD}Who are you there?$RESET In Slack, open your profile > ⋯ > ${BOLD}Copy member ID$RESET (like U0123ABCDEF)."
    say "You are the bot's owner: only you reach its settings, and it answers only those you let in."
  fi
  while [ -n "$SLACK_OWNER_ID" ] || [ "$AUTO" != 1 ]; do
    [ -n "$SLACK_OWNER_ID" ] || {
      ask_id "Your Slack member ID" U0123ABCDEF "$SLACK_ID"
      SLACK_OWNER_ID=$REPLY
    }
    ! check_slack_member "$SLACK_OWNER_ID" || break
    slack_error=$(json_str error)
    retry "$SLACK_OWNER_ID is not a person in the $SLACK_TEAM workspace${slack_error:+ ($slack_error)}."
    SLACK_OWNER_ID=''
  done
  settled Slack
}

check_discord() {
  token_shaped "$DISCORD_BOT_TOKEN" || {
    ERR="That does not look like a Discord bot token."
    return 1
  }
  call https://discord.com/api/v10/applications/@me "Authorization: Bot $DISCORD_BOT_TOKEN"
  case $HTTP_CODE in
    200) ;;
    401)
      ERR="Discord rejected this token. Copy the Bot Token from the developer portal."
      return 1
      ;;
    *)
      ERR="Discord is unreachable (HTTP $HTTP_CODE). Try again."
      return 1
      ;;
  esac
  ! json_true bot_require_code_grant || {
    ERR="Disable \"Requires OAuth2 Code Grant\" on the Bot page, then try again."
    return 1
  }
  DISCORD_APP_ID=$(json_str id)
  DISCORD_APP=$(json_str name)
}

# GATEWAY_MESSAGE_CONTENT is bit 18 of the application flags, its "limited"
# variant (unverified bots) bit 19.
# ponytail: tests every "flags" number in the reply, since scraping cannot tell
# the application's from the nested bot user's. A false yes needs an
# HTTP-interactions-only bot, which a bot made for Wirebot is not.
message_content_bits() { [ $(($1 / 262144 % 4)) -ne 0 ]; }
discord_intent_enabled() {
  call https://discord.com/api/v10/applications/@me "Authorization: Bot $DISCORD_BOT_TOKEN"
  for discord_flags in $(printf '%s' "$HTTP_BODY" | grep -o '"flags" *: *[0-9][0-9]*' | sed 's/.*: *//'); do
    ! message_content_bits "$discord_flags" || return 0
  done
  return 1
}

setup_discord() {
  [ "$AUTO" != 1 ] || [ -n "$DISCORD_OWNER_ID$DISCORD_ALLOWED_USER_IDS" ] ||
    die "Discord needs --discord-token and --discord-owner-id together when using --yes."
  if [ -z "$DISCORD_BOT_TOKEN" ]; then
    say "${BOLD}Create the app.$RESET Name it anything: that is your bot's name."
    link "https://discord.com/developers/applications?new_application=true"
    say "Then on its ${BOLD}Bot$RESET page press ${BOLD}Reset Token$RESET and copy it."
    printf '\n'
  fi
  while :; do
    if [ -z "$DISCORD_BOT_TOKEN" ]; then
      ask_secret "Bot token"
      DISCORD_BOT_TOKEN=$REPLY
    fi
    ! check_discord || break
    retry "$ERR"
    DISCORD_BOT_TOKEN=''
  done
  ok "Connected to the $DISCORD_APP application"

  people Discord 123456789012345678 "$DISCORD_ID" "$DISCORD_ADMIN_USER_IDS"
  if [ -z "$DISCORD_OWNER_ID" ] && [ "$AUTO" != 1 ]; then
    printf '\n'
    say "${BOLD}Who are you there?$RESET In Discord: Settings > Advanced > enable Developer Mode,"
    say "then right-click your profile > ${BOLD}Copy User ID$RESET. You are the bot's owner: only you"
    say "reach its settings, and it answers only those you let in."
    ask_id "Your Discord user ID" 123456789012345678 "$DISCORD_ID"
    DISCORD_OWNER_ID=$REPLY
  fi
  settled Discord

  until discord_intent_enabled; do
    if [ "$AUTO" = 1 ]; then
      warn "Message Content Intent is off: enable it at https://discord.com/developers/applications/$DISCORD_APP_ID/bot"
      break
    fi
    printf '\n'
    say "${BOLD}One toggle left.$RESET On the Bot page, under Privileged Gateway Intents, switch on"
    say "${BOLD}Message Content Intent$RESET and Save. Discord drops the connection without it."
    link "https://discord.com/developers/applications/$DISCORD_APP_ID/bot"
    ask "Press Enter when it is on (or type skip)"
    [ "$REPLY" != skip ] || break
  done
  printf '\n'
  say "${BOLD}Invite your bot$RESET to a server (direct messages work without one):"
  link "https://discord.com/oauth2/authorize?client_id=$DISCORD_APP_ID&scope=bot+applications.commands&permissions=$DISCORD_PERMISSIONS"
}

setup_channels() {
  # Whatever came from flags, the environment or an earlier .env gets verified.
  channels=''
  if [ -n "$TELEGRAM_BOT_TOKEN" ]; then
    setup_telegram
    channels="$channels Telegram"
  fi
  if [ -n "$SLACK_BOT_TOKEN$SLACK_APP_TOKEN" ]; then
    setup_slack
    channels="$channels Slack"
  fi
  if [ -n "$DISCORD_BOT_TOKEN" ]; then
    setup_discord
    channels="$channels Discord"
  fi
  if [ "$AUTO" = 1 ]; then
    [ -n "$channels" ] || die "With --yes, configure at least one messenger (see --help)."
    return
  fi
  while :; do
    if [ -n "$channels" ]; then
      printf '\n'
      confirm "Connect another messenger?" N || return 0
    fi
    say "Where do you want to talk to your agents?"
    say "  ${BOLD}1$RESET  Telegram  ${DIM}richest: files, voice, Mini App$RESET"
    say "  ${BOLD}2$RESET  Slack     ${DIM}DMs and channel threads$RESET"
    say "  ${BOLD}3$RESET  Discord   ${DIM}DMs and threads, files both ways$RESET"
    ask "Pick one" 1
    printf '\n'
    case $REPLY in
      1 | [Tt]*) setup_telegram && channels="$channels Telegram" ;;
      2 | [Ss]*) setup_slack && channels="$channels Slack" ;;
      3 | [Dd]*) setup_discord && channels="$channels Discord" ;;
      *) warn "Type 1, 2 or 3." ;;
    esac
  done
}

# ── Web address ──────────────────────────────────────────────────────────────

# host_of URL → lower-case host, no scheme, path or port
host_of() { printf '%s' "$1" | tr 'A-Z' 'a-z' | sed -E 's#^[a-z]+://##; s#[/?].*$##; s#:[0-9]+$##'; }
port_of() { printf '%s' "$1" | sed -E 's#^[A-Za-z]+://##; s#[/?].*$##' | sed -n -E 's#.*:([0-9]+)$#\1#p'; }

ports_busy() {
  command -v ss >/dev/null 2>&1 || return 1
  ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq ':(80|443)$'
}

public_health() {
  curl -fsS --connect-timeout 4 --max-time 8 "$PUBLIC_URL/healthz" 2>/dev/null | grep -q '"ok" *: *true'
}

# Behind Cloudflare's proxy the origin must answer in whatever SSL mode the
# zone uses: plain HTTP on 80 for Flexible (a redirect to HTTPS would loop),
# any certificate on 443 for Full, a trusted one for Full (strict). Cloudflare
# hands /.well-known/acme-challenge/ to the origin, so Let's Encrypt works
# through the proxy; Caddy's own CA is the fallback when it does not.
# ponytail: the origin answers anyone, not only Cloudflare's address ranges.
# Firewall 80/443 to those ranges if direct hits on the IP ever matter.
write_caddyfile() {
  if [ "$PROXIED" = 1 ]; then
    printf 'http://%s, https://%s {\n\ttls {\n\t\tissuer acme\n\t\tissuer internal\n\t}\n\treverse_proxy wirebot:8787\n}\n' \
      "$DOMAIN" "$DOMAIN"
  else
    printf '%s {\n\treverse_proxy wirebot:8787\n}\n' "$DOMAIN"
  fi >Caddyfile
}

# Decides whether the domain can serve Wirebot, and whether Caddy should.
# ponytail: IPv4 only. An AAAA-only domain reads as "does not resolve".
check_domain() {
  my_ip=$(curl -4 -fsS --max-time 8 https://icanhazip.com 2>/dev/null ||
    curl -4 -fsS --max-time 8 https://api.ipify.org 2>/dev/null || true)
  my_ip=$(strip_spaces "$my_ip")
  dns_ips=$({ getent ahostsv4 "$DOMAIN" || getent hosts "$DOMAIN" || true; } 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
  direct=0 PROXIED=0
  case " $dns_ips" in
    *" ${my_ip:-none} "*) direct=1 ;;
    *) ! curl -sI --max-time 8 "http://$DOMAIN/" 2>/dev/null | grep -qi '^server: *cloudflare' || PROXIED=1 ;;
  esac

  if public_health; then
    ok "$PUBLIC_URL already serves Wirebot over HTTPS."
    [ -n "$CADDY" ] || CADDY=0
  else
    if [ "$PROXIED" = 1 ]; then
      info "$DOMAIN is proxied through Cloudflare."
    elif [ "$direct" = 1 ]; then
      ok "$DOMAIN points straight at this server ($my_ip)."
    elif [ -z "$dns_ips" ]; then
      warn "$DOMAIN does not resolve yet. Add an A record pointing at ${my_ip:-this server}."
      [ "$AUTO" = 1 ] || confirm "Use it anyway? (HTTPS starts working once DNS does)" N || return 1
    else
      warn "$DOMAIN resolves to ${dns_ips}but this server is ${my_ip:-unknown}."
      [ "$AUTO" = 1 ] || confirm "Use it anyway? (fine behind NAT or a load balancer)" N || return 1
    fi
    [ -n "$CADDY" ] || offer_caddy
  fi
  [ "$CADDY" != 1 ] || write_caddyfile
}

offer_caddy() {
  CADDY=0
  if [ -n "$(port_of "$PUBLIC_URL")" ]; then
    return 0
  elif ports_busy; then
    info "Ports 80/443 are already taken on this server, so Caddy is not an option."
    say "  Point your existing web server at ${BOLD}127.0.0.1:$PORT$RESET for $DOMAIN."
    ! command -v caddy >/dev/null 2>&1 ||
      say "  Caddyfile:  ${BOLD}$DOMAIN { reverse_proxy 127.0.0.1:$PORT }$RESET"
  elif [ "$AUTO" = 1 ]; then
    info "Nothing serves $DOMAIN on this server. Pass --caddy to have the installer run Caddy."
  elif [ "$PROXIED" = 1 ]; then
    say "Cloudflare needs a web server on this machine to forward to, and nothing listens"
    say "on ports 80/443 yet. Caddy can run next to Wirebot as that server; it works with"
    say "every Cloudflare SSL mode and fetches its own Let's Encrypt certificate."
    ! confirm "Set up Caddy behind Cloudflare?" Y || CADDY=1
  else
    say "HTTPS is not working for $DOMAIN yet. Caddy can run next to Wirebot as a reverse"
    say "proxy that obtains and renews a Let's Encrypt certificate on its own."
    ! confirm "Set up Caddy for automatic HTTPS?" Y || CADDY=1
  fi
}

setup_public_url() {
  if [ -z "$PUBLIC_URL" ] && [ "$AUTO" != 1 ]; then
    say "The web app and the Telegram Mini App need a public HTTPS address. Without one,"
    say "Wirebot opens a free Cloudflare quick tunnel: it works, but its URL changes on"
    say "every restart. A (sub)domain pointed at this server makes it permanent."
    printf '\n'
  fi
  while :; do
    if [ -z "$PUBLIC_URL" ]; then
      [ "$AUTO" != 1 ] || break
      ask "Domain for Wirebot, like bot.example.com (Enter to skip)"
      PUBLIC_URL=$REPLY
      [ -n "$PUBLIC_URL" ] || break
    fi
    DOMAIN=$(host_of "$PUBLIC_URL")
    if matches "$DOMAIN" '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$'; then
      url_port=$(port_of "$PUBLIC_URL")
      PUBLIC_URL=https://$DOMAIN${url_port:+:$url_port}
      ! check_domain || break
    else
      retry "\"$PUBLIC_URL\" is not a domain name."
    fi
    PUBLIC_URL='' DOMAIN=''
  done
  [ -n "$PUBLIC_URL" ] || {
    CADDY=0
    info "No domain: Wirebot will use a Cloudflare quick tunnel."
  }
}

# ── Launch ───────────────────────────────────────────────────────────────────

health() {
  docker compose exec -T wirebot as-agent sh -c 'curl -fsS --max-time 5 "http://127.0.0.1:${PORT:-8787}/healthz"' 2>/dev/null
}
wait_until() { # wait_until TRIES CMD…, two seconds apart
  wait_left=$1
  shift
  until "$@"; do
    wait_left=$((wait_left - 1))
    [ "$wait_left" -gt 0 ] || return 1
    sleep 2
  done
}
wirebot_up() { health | grep -q '"ok" *: *true'; }

launch() {
  write_env
  write_compose
  spin "Starting Wirebot" docker compose up -d --remove-orphans || die "docker compose up failed."
  spin "Waiting for Wirebot to come up" wait_until 60 wirebot_up || {
    docker compose logs --tail 30 wirebot 2>&1 | sed 's/^/    /' >&2
    die "Wirebot did not become healthy. Its last log lines are above."
  }
  [ -n "$PUBLIC_URL" ] || return 0
  if [ "$CADDY" = 1 ]; then
    # A re-run may have rewritten the Caddyfile under a Caddy that is already up.
    docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 || true
    spin "Getting a certificate for $DOMAIN" wait_until 30 public_health ||
      warn "$PUBLIC_URL does not answer yet. Check DNS and that ports 80 and 443 are open in your firewall."
  elif public_health; then
    ok "$PUBLIC_URL serves Wirebot."
  else
    warn "$PUBLIC_URL does not reach Wirebot yet; the web app stays unavailable until it does."
  fi
}

# ── Auto-updater ─────────────────────────────────────────────────────────────

install_updater() {
  if [ "$AUTO_UPDATE" != 1 ]; then
    info "Skipped. Update by hand: cd $DIR && docker compose pull && docker compose up -d"
    return
  fi
  if [ ! -d /run/systemd/system ]; then
    warn "No systemd here, so no auto-updater. Update by hand: cd $DIR && docker compose pull && docker compose up -d"
    return
  fi
  cat >"$DIR/updater.sh" <<'EOF'
#!/bin/sh
# Wirebot auto-updater, installed by install.sh and run by a systemd service.
# Every hour it pulls the images named in docker-compose.yml. Once a newer one
# has arrived, it asks Wirebot's /healthz every minute whether work is in
# flight and recreates the containers after five idle answers in a row.
set -u
cd "$(dirname "$0")" || exit 1
export COMPOSE_PROGRESS=quiet

update_pending() {
  for cid in $(docker compose ps -q); do
    running=$(docker inspect -f '{{.Image}}' "$cid") || continue
    pulled=$(docker image inspect -f '{{.Id}}' "$(docker inspect -f '{{.Config.Image}}' "$cid")") || continue
    [ "$running" = "$pulled" ] || return 0
  done
  return 1
}

# An unreachable Wirebot counts as idle: an update may be what fixes it.
busy() {
  docker compose exec -T wirebot as-agent sh -c 'curl -fsS --max-time 10 "http://127.0.0.1:${PORT:-8787}/healthz"' 2>/dev/null |
    grep -q '"busy" *: *true'
}

while :; do
  if docker compose pull -q && update_pending; then
    echo "A newer image is here; waiting for five idle checks in a row."
    idle=0 announced=0
    while [ "$idle" -lt 5 ]; do
      if busy; then
        # Said once per busy stretch: a long task must not fill the journal.
        [ "$announced" = 1 ] || echo "Wirebot is working; waiting for it to go quiet."
        idle=0 announced=1
      else
        idle=$((idle + 1)) announced=0
      fi
      [ "$idle" -ge 5 ] || sleep 60
    done
    echo "Updating."
    # Only services that are running: a stack stopped on purpose stays stopped.
    # shellcheck disable=SC2046
    docker compose up -d $(docker compose ps --services) && docker image prune -f >/dev/null
  fi
  sleep 3600
done
EOF
  chmod 755 "$DIR/updater.sh"
  cat >"/etc/systemd/system/$NAME-updater.service" <<EOF
[Unit]
Description=Wirebot auto-updater ($DIR)
After=docker.service network-online.target
Wants=docker.service network-online.target

[Service]
ExecStart=/bin/sh $DIR/updater.sh
Restart=always
RestartSec=60

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload && systemctl enable "$NAME-updater.service" >/dev/null 2>&1 &&
    systemctl restart "$NAME-updater.service" || {
    warn "Could not start $NAME-updater.service; see: systemctl status $NAME-updater"
    return 0
  }
  ok "$NAME-updater.service checks hourly and updates only while Wirebot is idle."
}

summary() {
  printf '\n  %s%s Wirebot is running%s\n\n' "$GREEN$BOLD" "$G_OK" "$RESET"
  say "Your first message to the bot signs in its agent; /login claude or /login codex any time."
  [ -z "$SLACK_TEAM" ] || say "In Slack that is /wirebot login claude or /wirebot login codex."
  [ -z "$TG_BOT" ] || say "Telegram   open https://t.me/$TG_BOT and send /start"
  [ -z "$SLACK_TEAM" ] || say "Slack      DM the app in $SLACK_TEAM and send /wirebot start"
  [ -z "$DISCORD_APP" ] || say "Discord    DM $DISCORD_APP and send /start"
  [ -z "$PUBLIC_URL" ] || say "Web app    $PUBLIC_URL/app"
  say "Others     let them in on the Access page of the settings, which only you, the owner, can open"
  say "Files      $DIR (docker-compose.yml, .env)"
  say "Logs       cd $DIR && docker compose logs -f"
  [ ! -f "/etc/systemd/system/$NAME-updater.service" ] || say "Updates    automatic: journalctl -u $NAME-updater"
  printf '\n'
}

# Offline check of the pure helpers: sh install.sh --self-test
self_test() {
  check() { [ "$2" = "$3" ] || die "self-test: $1: expected '$3', got '$2'"; }
  HTTP_BODY='{"ok":true,"result":[{"update_id":42,"message":{"message_id":7,"from":{"id":111,"is_bot":false,"first_name":"Ann","username":"ann"},"chat":{"id":111,"type":"private"},"reply_to_message":{"from":{"id":999,"is_bot":true,"username":"other_bot"}},"text":"/start wirebot"}}]}'
  tg_from=$(printf '%s' "$HTTP_BODY" | grep -o '"from":{[^}]*}' | head -n 1)
  check update_id "$(json_num update_id)" 42
  check from.id "$(json_num id "$tg_from")" 111
  check from.username "$(json_str username "$tg_from")" ann
  json_true ok || die "self-test: ok"
  ! json_true is_bot "$tg_from" || die "self-test: is_bot"
  check spaced "$(json_str error '{"ok": false, "error": "invalid_auth"}')" invalid_auth
  check discord-id "$(json_str id '{"id": "1234567890123456789", "name": "x", "bot": {"id": "5"}}')" 1234567890123456789
  parse_response "body line${NL}second${NL}200"
  check http-code "$HTTP_CODE" 200
  check http-body "$HTTP_BODY" "body line${NL}second"
  check host "$(host_of 'HTTPS://Bot.Example.com:8443/app?x=1')" bot.example.com
  check port "$(port_of 'https://bot.example.com:8443/app')" 8443
  check no-port "$(port_of 'bot.example.com')" ''
  check name "$(name_for /opt/wirebot)" wirebot
  check second-name "$(name_for '/srv/Wirebot Work')" wirebot-work
  check other-name "$(name_for /opt/pets)" wirebot-pets
  TMP=$(mktemp -d)
  trap cleanup EXIT
  NAME=wirebot-pets PORT=8790 CADDY=1 IMAGE=example.com/wirebot:1.2.3-beta4
  (cd "$TMP" && write_compose)
  check kept-name "$(compose_name "$TMP/docker-compose.yml")" wirebot-pets
  check kept-port "$(compose_port "$TMP/docker-compose.yml")" 8790
  check kept-image "$(compose_image "$TMP/docker-compose.yml")" example.com/wirebot:1.2.3-beta4
  printf '  db:\n    image: postgres\n  wirebot:\n    # mine\n    image: "x/y:1" # pinned\n' >"$TMP/own.yml"
  check own-image "$(compose_image "$TMP/own.yml")" x/y:1
  printf '  wirebot:\n    build: .\n  db:\n    image: postgres\n' >"$TMP/own.yml"
  check no-image "$(compose_image "$TMP/own.yml")" ''
  printf "      - '0.0.0.0:8800:8787/tcp' # mine\n" >"$TMP/own.yml"
  check own-port "$(compose_port "$TMP/own.yml")" 8800
  printf '      - 8801:8787\n' >"$TMP/own.yml"
  check bare-port "$(compose_port "$TMP/own.yml")" 8801
  message_content_bits 262144 || die "self-test: intent bit 18"
  message_content_bits 8953856 || die "self-test: intent bit 19"
  ! message_content_bits 8388608 || die "self-test: intent off"
  ! message_content_bits 0 || die "self-test: intent zero"
  token_shaped '123:AAH-x_y.z' || die "self-test: token_shaped accepts"
  ! token_shaped 'a"b' || die "self-test: token_shaped rejects quotes"
  ! token_shaped '' || die "self-test: token_shaped rejects empty"
  check plain "$(dotenv 'a#b  # c')" 'a#b'
  check quoted "$(dotenv '"a # b" # c')" 'a # b'
  check ids "$(ids " u0123abc ,W9ZZ${NL}")" U0123ABC,W9ZZ
  check ids-apart "$(ids '111 222')" '111 222'
  check ids-zeros "$(ids '000123, 0405,000')" 123,405,000
  check first-owner "$(owner_of 111,222 '')" 111
  check admin-owner "$(owner_of U111,U222 U333,U222)" U222
  check admin-of-all "$(owner_of '*' U333,U222)" U333
  check no-owner "$(owner_of '*' '')" ''
  check no-admin-let-in "$(owner_of U111 U333)" ''

  # run_on .ENV [ANSWER [OPTION…]] → the messengers' part of the .env after a run over it, with all
  # tokens good: an unattended one, or one whose every question gets this answer.
  run_on() {
    (
      cd "$TMP"
      printf '%s\n' "$1" >.env
      for key in $MANAGED $ADMINS; do eval "$key=''"; done
      NO_COLOR=1
      setup_ui
      self_test_answer=${2:-} AUTO=0
      [ -n "$self_test_answer" ] || AUTO=1
      ask() {
        [ "$AUTO" != 1 ] || die "self-test: nobody is there to answer: $1"
        case $1 in *Connect*) REPLY=n ;; *) REPLY=$self_test_answer ;; esac
      }
      call() {
        HTTP_CODE=200 HTTP_BODY='{"ok": true, "id": "1", "username": "x", "name": "x", "team": "x", "bot_id": "B1", "flags": 262144}'
      }
      [ $# -lt 3 ] || {
        shift 2
        parse_args "$@"
      }
      load_env >said
      setup_channels >>said
      write_env
      sort .env | grep -v TOKEN
    )
  }
  telegram='TELEGRAM_BOT_TOKEN=1:x' discord='DISCORD_BOT_TOKEN=x'
  slack="SLACK_BOT_TOKEN=xoxb-x${NL}SLACK_APP_TOKEN=xapp-x"
  check run-owner "$(run_on "$telegram${NL}TELEGRAM_OWNER_ID=9${NL}TELEGRAM_ALLOWED_USER_IDS=111,222")" \
    "TELEGRAM_ALLOWED_USER_IDS=9,111,222${NL}TELEGRAM_OWNER_ID=9"
  check run-older "$(run_on "$telegram${NL}TELEGRAM_ALLOWED_USER_IDS=\"111, 222\"")" \
    "TELEGRAM_ALLOWED_USER_IDS=111,222${NL}TELEGRAM_OWNER_ID=111"
  check run-zeros "$(run_on "$telegram${NL}TELEGRAM_OWNER_ID=000111${NL}TELEGRAM_ALLOWED_USER_IDS=0222,0111")" \
    "TELEGRAM_ALLOWED_USER_IDS=222,111${NL}TELEGRAM_OWNER_ID=111"
  check run-me "$(run_on "$telegram${NL}TELEGRAM_ALLOWED_USER_IDS=111,222" y)" \
    "TELEGRAM_ALLOWED_USER_IDS=111,222${NL}TELEGRAM_OWNER_ID=111"
  check run-not-me "$(run_on "$telegram${NL}TELEGRAM_ALLOWED_USER_IDS=111,222" 222)" \
    "TELEGRAM_ALLOWED_USER_IDS=111,222${NL}TELEGRAM_OWNER_ID=222"
  check run-not-admin "$(run_on "$slack${NL}SLACK_ALLOWED_USER_IDS=*${NL}SLACK_ADMIN_USER_IDS=U111,U222" u222)" \
    "SLACK_ADMIN_USER_IDS=U111,U222${NL}SLACK_ALLOWED_USER_IDS=*${NL}SLACK_OWNER_ID=U222"
  one_owner="$telegram${NL}TELEGRAM_OWNER_ID=111${NL}TELEGRAM_ALLOWED_USER_IDS=111"
  check run-again "$(run_on "$one_owner")" "TELEGRAM_ALLOWED_USER_IDS=111${NL}TELEGRAM_OWNER_ID=111"
  check run-other-owner "$(run_on "$one_owner" '' --telegram-owner-id 222)" \
    "TELEGRAM_ALLOWED_USER_IDS=222${NL}TELEGRAM_OWNER_ID=222"
  check run-both "$(run_on "$one_owner" '' --telegram-owner-id 222 --telegram-user-ids 111)" \
    "TELEGRAM_ALLOWED_USER_IDS=222,111${NL}TELEGRAM_OWNER_ID=222"
  check run-admins "$(run_on "$discord${NL}DISCORD_ALLOWED_USER_IDS=111111111111111,222222222222222 # us${NL}DISCORD_ADMIN_USER_IDS=222222222222222 # me")" \
    "DISCORD_ADMIN_USER_IDS=222222222222222 # me${NL}DISCORD_ALLOWED_USER_IDS=111111111111111,222222222222222${NL}DISCORD_OWNER_ID=222222222222222"
  check run-everyone "$(run_on "$slack${NL}SLACK_ALLOWED_USER_IDS=*")" 'SLACK_ALLOWED_USER_IDS=*'
  grep -q 'Nobody is the owner in Slack' "$TMP/said" || die "self-test: no word of a Slack without an owner"
  check run-asked "$(run_on "$slack${NL}SLACK_ALLOWED_USER_IDS=*" u0mine)" \
    "SLACK_ALLOWED_USER_IDS=*${NL}SLACK_OWNER_ID=U0MINE"
  check run-first "$(run_on "$discord" 333333333333333)" \
    "DISCORD_ALLOWED_USER_IDS=333333333333333${NL}DISCORD_OWNER_ID=333333333333333"
  for wrong in 'TELEGRAM_OWNER_ID=1,2' 'TELEGRAM_OWNER_ID=@ann' 'TELEGRAM_OWNER_ID=000' 'TELEGRAM_ALLOWED_USER_IDS=*' 'TELEGRAM_ALLOWED_USER_IDS=1,,2'; do
    ! (run_on "$telegram${NL}$wrong") >/dev/null 2>&1 || die "self-test: took $wrong"
  done
  RESET='' DIM='' GREEN='' G_FULL='#' G_EMPTY='-'
  check bar "$(bar 1 4 8)" '##------'
  echo "self-test passed"
}

main() {
  parse_args "$@"
  if [ "$SELF_TEST" = 1 ]; then
    self_test
    exit 0
  fi
  # Piped from curl, stdin is this script. Nothing below may read it.
  exec </dev/null
  export COMPOSE_PROGRESS=quiet
  setup_ui
  preflight
  TMP=$(mktemp -d)
  LOG=$TMP/log
  trap cleanup EXIT
  trap 'exit 130' INT TERM
  banner
  step "Docker"
  ensure_docker
  step "Wirebot image"
  prepare_dir
  pull_image
  step "Connect a messenger"
  setup_channels
  step "Web address"
  setup_public_url
  step "Launch"
  launch
  step "Automatic updates"
  install_updater
  summary
}

# Last line on purpose: a truncated download must never run half a script.
main "$@"
