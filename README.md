# 🤖 Wirebot

Wirebot brings coding agents to your messenger: Codex and Claude, full agents you talk to from Telegram, Slack, or Discord, built on a transport layer designed so more messengers — and more agents — can follow.

Think of it as OpenClaw or Hermes Agent with a different philosophy:

* **The agents' own harnesses.** Wirebot runs Codex and Claude the way they run on your computer — the Codex CLI and the Claude Agent SDK — through their official [Agent Client Protocol](https://agentclientprotocol.com) adapters. Turns, tools, skills, approvals, sign-in and context compaction are the agent's own; Wirebot is the **transport**.
* **One protocol for every agent.** Wirebot speaks ACP and nothing else, so each agent's models, modes and commands show up on their own, and another ACP agent is one more entry in a table.
* **Configured once, seen by all.** Skills, instructions and MCP servers are set up once, and every agent has them. A chat can switch agents with `/model`, and the next one knows what was said with the others; agents can hand each other tasks.

Out of the box:

* **Rich Telegram I/O** — text and files in one message in both directions, albums, voice messages with automatic transcription, forwarded and replied-to context, questions with buttons, polls and other structured messages.
* **Slack over Socket Mode** — direct messages, channel threads, questions with buttons, files both ways, commands, and scheduled runs without a public webhook.
* **Discord** — direct messages and server threads, files in both directions, voice messages, approvals, native commands, settings, and scheduled runs with no public endpoint.
* **Yours alone, until you let others in** — each bot answers its owner. People, a Telegram group, a Slack channel or a Discord server are let in by name in the settings, which only the owner can open.
* **A real agent experience** — streamed replies and thinking, interactive approvals, sessions that survive a restart, group chats, and guest mentions.
* **Every provider, every model** — pick the provider and model for each chat with `/model`, and the defaults for new chats in Settings.
* **Scheduled runs** — describe an automation in plain language, and Wirebot runs it when it is due.
* **A web app** — in Telegram as a Mini App and in a browser: the defaults of new chats, MCP servers, skills, schedules, and each provider's usage limits.
* **Pinned agents** — each release pins the agents' adapters and CLIs (`package.json`, `bun.lock`), so nothing depends on a global installation.

## Deployment

### Quick install

On a fresh Linux server (x86_64 or arm64), one command sets everything up:

```sh
curl -fsSL https://raw.githubusercontent.com/sadfun/wirebot/main/install.sh | sudo sh
```

The wizard takes about five minutes and is safe to re-run. It:

1. Installs the latest Docker Engine if the server has none.
2. Walks you through connecting Telegram, Slack, or Discord, and verifies every token against the messenger's API before using it. It also takes your own user ID there: you are the bot's [owner](#who-may-use-it), and it answers you alone until you let others in. On Telegram it learns the ID from a message you send the bot.
3. Optionally takes a (sub)domain for `PUBLIC_URL`, checks whether it points straight at the server or through Cloudflare's proxy, and offers to run [Caddy](https://caddyserver.com) next to Wirebot when nothing serves it yet: automatic HTTPS for a direct domain, or an origin that works with every Cloudflare SSL mode for a proxied one.
4. Writes `docker-compose.yml` and `.env` to `/opt/wirebot`, starts Wirebot, and waits for it to report healthy.
5. Registers `wirebot-updater.service`, which keeps Wirebot current without interrupting work (see [Updates](#updates)).

Then open the bot and say hello: Wirebot asks which provider you use and signs it in to your ChatGPT or Claude plan.

For unattended installs, pass `--yes` and give everything as flags or as the environment variables from the [configuration reference](#configuration-reference) (the environment keeps secrets out of the process list):

```sh
export TELEGRAM_BOT_TOKEN=123456:replace-me TELEGRAM_OWNER_ID=123456789
curl -fsSL https://raw.githubusercontent.com/sadfun/wirebot/main/install.sh |
  sudo -E sh -s -- --yes --public-url https://bot.example.com --caddy
```

`--codex-api-key` and `--anthropic-api-key` sign the agents in with API keys instead of plans. `sh install.sh --help` lists every option.

### Run with Docker manually

Requirements: Docker (or any OCI runtime) and at least one configured Telegram, Slack, or Discord connector.

Create a directory with a `docker-compose.yml`:

```yaml
services:
  wirebot:
    image: ghcr.io/sadfun/wirebot:latest
    restart: unless-stopped
    env_file: .env
    volumes:
      - wirebot-data:/data

volumes:
  wirebot-data:
```

And a `.env` next to it:

```dotenv
TELEGRAM_BOT_TOKEN=123456:replace-me
TELEGRAM_OWNER_ID=123456789
# The same ID again until 0.7.0 is released: `latest` is 0.6.1, which reads it here.
TELEGRAM_ALLOWED_USER_IDS=123456789
```

`TELEGRAM_OWNER_ID` is your own user ID, which [@userinfobot](https://t.me/userinfobot) tells you. The bot answers you alone until you [let others in](#who-may-use-it).

For Slack instead, or as well, follow the [Slack connector setup](docs/slack.md) and set `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, and `SLACK_OWNER_ID`. For Discord, follow the [Discord connector setup](docs/discord.md) and set `DISCORD_BOT_TOKEN` and `DISCORD_OWNER_ID`.

Until 0.7.0 is released, `latest` is 0.6.1. It has no Access page, and needs your ID in `SLACK_ALLOWED_USER_IDS` and `DISCORD_ALLOWED_USER_IDS` too. What this page describes is in `ghcr.io/sadfun/wirebot:0.7.0-beta4`.

Then:

```sh
docker compose up -d
```

Open a private chat with the bot and start setup: send `/start` on Telegram or Discord, or `/wirebot start` on Slack. No API key is required: your first message asks which provider you use and [signs it in](#sign-in-the-providers) to your ChatGPT or Claude plan.

### Several Wirebots

Everyone [let in](#who-may-use-it) to a Wirebot shares its files, accounts, chats, skills and MCP servers. To keep a job, a project and your personal life apart, or colleagues' work from yours, run a Wirebot for each: another container with a volume of its own and a bot of its own, which the agents of the others cannot reach. You switch between them by writing to another bot. The installer puts one more beside the first when you name another directory:

```sh
curl -fsSL https://raw.githubusercontent.com/sadfun/wirebot/main/install.sh | sudo sh -s -- --dir /opt/wirebot-work
```

The directory's name is what Docker knows it by, its volume (`wirebot-work_wirebot-data`) and its updater (`wirebot-work-updater.service`) included. Its web app is on the first free port from 8787 on `127.0.0.1`. The Caddy that the installer offers serves only the Wirebot it came with: for several domains on one server, put a web server of your own in front.

### The machine model

The container filesystem is the **image**: Ubuntu, the wirebot binary, the pinned agents, and a preinstalled toolset (git, python3, build-essential, ffmpeg, imagemagick, jq, ripgrep, and more). Updating Wirebot means pulling a new image and recreating the container — the image is never modified in place.

Everything personal lives in the **`/data` volume** and survives every update:

| Path                 | Contents                                                                          |
|----------------------|-----------------------------------------------------------------------------------|
| `/data/workspace`    | The files the agents work on, in every chat (`WIREBOT_WORKSPACE`)                 |
| `/data/home`         | The agent user's home: dotfiles, SSH keys, git config, `~/.local`, caches         |
| `/data/usr-local`    | `/usr/local` is a symlink here: `make install`, static binaries, pip/npm prefixes |
| `/data/linuxbrew`    | `/home/linuxbrew` is a symlink here: an optional Homebrew installation            |
| `/data/codex-home`   | Codex's sign-in, `config.toml` and sessions (`CODEX_HOME`)                        |
| `/data/claude-home`  | Claude's sign-in, `settings.json` and sessions (`CLAUDE_CONFIG_DIR`)              |
| `/data/shared`       | Skills and instructions every agent sees (see [Shared skills](#shared-skills-instructions-and-mcp-servers)) |
| `/data/services`     | The agents' long-running programs (see [The messengers' own APIs](#the-messengers-own-apis)) |
| `/data/wirebot`      | What Wirebot keeps: settings and who may use it, chats and what was said in them, tasks, schedules |
| `/data/events`, `/data/records`, `/data/outbound` | The copy of the bots' events, chats written out for an agent to read, files on their way to a messenger |

The last two rows are Wirebot's own: the agents read them and cannot change them, nor make a file or folder directly in `/data`.

The agents run as an ordinary user with passwordless sudo, so `apt-get install` works — but apt installs land outside `/data` and disappear on the next image update. A one-off need can use apt; software worth keeping belongs in `/usr/local`, the home directory, or Homebrew. The bundled `wirebot-runtime` skill tells the agents so. Popular missing tools are good candidates for the image itself; open an issue.

Inside the container the agents' own command sandboxes are off: Codex starts in its Full access mode and Claude in `bypassPermissions`, because the container is the sandbox and the machine belongs to the agents. Codex's other modes run each command in a sandbox of its own, which Docker's default profiles keep from starting, so Wirebot does not offer them in the container. To let an agent change nothing, make the chat [read-only](#read-only), which works for every provider.

Each agent's configuration is its own file, `/data/codex-home/config.toml` and `/data/claude-home/settings.json`: Wirebot writes it on the first start, and you edit it as you would on your computer. Only two of Codex's keys stay Wirebot's: `project_root_markers`, and `cli_auth_credentials_store` when you have not set it.

Anything with access to the container has access to everything in it, including the agents' credentials: treat the container and its volume like a personal machine.

### What the agents cannot reach

An agent has root in the container and may do there what it likes, except for three things: it cannot read the messengers' tokens, it cannot change Wirebot itself, which is in `/wirebot`, and it cannot change what Wirebot keeps for itself in `/data`, the settings and [who may use it](#who-may-use-it) above all. The kernel's [Landlock](https://landlock.io) sees to it, with `sudo` too. Wirebot itself runs on nothing of the system, which the agents can change: it has its own libraries, and trusts only the certificate authorities built into it. Everything in `/data` is open to the agents to read, the providers' sign-ins too, and all but Wirebot's own to change. So is the bot, through [its API](#the-messengers-own-apis).

- **It needs** Linux 5.19 and Docker 23, or newer. Without them, as on Ubuntu 22.04 with its original kernel or in Docker Desktop, Wirebot works all the same and says in the first lines of its log that nothing keeps the agents from any of the three. Before Linux 6.2, as on Debian 12, an agent cannot change what is in Wirebot's own files, but can empty them, and so lose the settings, undo the latest change of them or stop Wirebot: the log says this too.
- **To enter the container**, run `docker compose exec wirebot as-agent bash`: you are the agents' user there, with their rights. A plain `docker compose exec wirebot bash` has the tokens in its environment, and runs programs an agent may have changed.
- **Do not** mount Docker's socket into the container or run it `privileged`: either leads around this. So does a Telegram Bot API server of your own at an `http://` address: an agent can take its place and be sent the token.
- **A certificate authority of your own**, as a company's proxy has, goes to Wirebot by `NODE_EXTRA_CA_CERTS`, a file you mount read-only; one added to the system reaches only the agents.
- **For the agents** a few things differ from an ordinary machine:
  - A new folder cannot be made directly in `/`, where `/app`, `/code`, `/nix`, `/src` and `/workspace` are ready, nor in `/data`; `/opt`, `/srv`, the workspace and the rest are as usual.
  - `sudo` works for the agents and all they start, their services too, but not in the shell of another user, over SSH into the container or in a `cron` job. Nothing else makes a program root: `su` needs `sudo` in front.
  - They can read and change files of root without `sudo`, which they could with it anyway.
  - No program gets `SYS_PTRACE`, though you give it to the container: a debugger can start a program, but not attach to one that runs. Nor does any get `NET_RAW`: `ping` works, but what listens to the network or makes packets of its own, such as `tcpdump` or `arping`, does not.
  - An agent can end Wirebot's process, as with `pkill -f wirebot`. The container then starts again, and the work goes on.

### Updates

```sh
docker compose pull && docker compose up -d
```

State lives in the volume, so recreating the container is safe. Images are tagged `latest` and `X.Y.Z` on GHCR; pin a version tag if you prefer explicit upgrades. The installer, run again, keeps the image that `docker-compose.yml` names until you name another: `--image ghcr.io/sadfun/wirebot:latest` takes you from a beta back to the releases, once there is a newer one.

The [quick install](#quick-install) automates this with `wirebot-updater.service`, a small systemd service running `/opt/wirebot/updater.sh`. Every hour it pulls the images named in `docker-compose.yml`. Once a newer one has arrived, it asks `/healthz` every minute whether Wirebot is working — the `busy` field is true while an agent works on something a chat or a scheduled run is waiting for, though not while it only waits for your answer — and recreates the containers after five idle answers in a row, so an update never cuts a running task short. A question still open then is withdrawn, and the agent asks it again as its work goes on after the update. Follow it with `journalctl -u wirebot-updater`; `systemctl disable --now wirebot-updater` turns it off. On a manual setup, [Watchtower](https://containrrr.dev/watchtower/) or your orchestrator can automate the pull instead.

### The web app URL

To expose the web app and Telegram Mini App, set a public HTTPS origin:

```dotenv
PUBLIC_URL=https://bot.example.com
```

and reverse-proxy that origin to the container's port 8787 (publish it in your compose file; the [quick install](#quick-install) can run Caddy for this).

Without `PUBLIC_URL`, Wirebot opens a [TryCloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/) with the cloudflared in the image. Quick tunnels are best-effort: Cloudflare offers no uptime guarantee, and the URL is a new one each time a tunnel opens. When a tunnel goes down, Wirebot opens another by itself, and links sent before stop working. Set `PUBLIC_URL` for an address that stays.

`WIREBOT_TUNNEL=off` never opens a tunnel. With neither a tunnel nor `PUBLIC_URL` there is no web app: others are let in by [`.env`](#who-may-use-it) alone, and `/config` in Slack and Discord opens a settings menu in the chat instead.

### Configuration reference

| Variable                    | Default                    | Purpose                                  |
|-----------------------------|----------------------------|------------------------------------------|
| `TELEGRAM_BOT_TOKEN`        | connector-dependent        | Bot token from @BotFather                |
| `TELEGRAM_OWNER_ID`         | connector-dependent        | The [owner](#who-may-use-it): your numeric user ID |
| `TELEGRAM_ALLOWED_USER_IDS` | unset                      | Others let in, user IDs with commas between |
| `SLACK_BOT_TOKEN`           | connector-dependent        | Slack bot OAuth token (`xoxb-…`)         |
| `SLACK_APP_TOKEN`           | connector-dependent        | Slack Socket Mode token (`xapp-…`)       |
| `SLACK_OWNER_ID`            | connector-dependent        | The owner: your member ID                |
| `SLACK_ALLOWED_USER_IDS`    | unset                      | Others let in, member IDs, or `*` for the whole workspace |
| `DISCORD_BOT_TOKEN`         | connector-dependent        | Discord application bot token            |
| `DISCORD_OWNER_ID`          | connector-dependent        | The owner: your user ID                  |
| `DISCORD_ALLOWED_USER_IDS`  | unset                      | Others let in, user IDs                  |
| `PUBLIC_URL`                | unset                      | Public HTTPS origin of the web app       |
| `WIREBOT_TUNNEL`            | `auto`                     | `off` disables the quick-tunnel fallback |
| `TELEGRAM_API_BASE`         | `https://api.telegram.org` | Alternate Bot API server for large files |
| `WIREBOT_AGENTS`            | every provider             | The providers to run, such as `claude,codex` |
| `WIREBOT_DATA_DIR`          | `/data` (container)        | Where Wirebot keeps its state; in the container leave it, as only `/data` is protected there |
| `WIREBOT_WORKSPACE`         | `/data/workspace`          | The agents' working directory            |
| `WIREBOT_API_PORT`          | `8788`                     | First of the messengers' API ports for agents (Telegram, then Slack, Discord) |
| `CODEX_API_KEY`             | unset                      | OpenAI API key instead of a ChatGPT plan |
| `ANTHROPIC_API_KEY`         | unset                      | Anthropic API key instead of a Claude plan |
| `HOST` / `PORT`             | `0.0.0.0` / `8787`         | Web app listener (container default)     |
| `LOG_LEVEL`                 | `info`                     | `debug`, `info`, `warn`, or `error`      |

Every variable Wirebot does not own reaches the agents' environment, so an agent's own settings, such as `OPENAI_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, work as they do on your computer. The messengers' tokens are not among them: the agents get the local addresses of [the messengers' own APIs](#the-messengers-own-apis) instead.

## Who may use it

Each messenger's bot has one owner, whom `.env` names by their own ID there: `TELEGRAM_OWNER_ID`, `SLACK_OWNER_ID`, `DISCORD_OWNER_ID`. The bot answers its owner alone, and only the owner reaches what is common to all: the [web app](#the-web-app) with the settings, and the commands `/config`, `/web`, `/login`, `/logout` and `/restart`.

The owner lets others in under **Settings → Access**, where people and places come up by name as you type:

|          | Someone, wherever they write to the bot | Everyone who writes to it in…           |
|----------|-----------------------------------------|-----------------------------------------|
| Telegram | a person                                | a group                                 |
| Slack    | a person                                | a channel, or the whole workspace       |
| Discord  | a person                                | a server, or a channel with its threads |

- **A place** lets people in there, and not to a direct chat with the bot; only Slack's whole workspace does both. None lets in other bots, nor, in Telegram, what is written in the name of a group or a channel. A Slack channel takes in the workspace's guests who are in it, the whole workspace its full members alone, and neither the people of another organization.
- **Telegram** lets no bot search for people. In the Mini App, **Choose people…** and **Choose a group…** open the lists of your own Telegram, if it is a recent one. Otherwise the search finds those who wrote to the bot, the groups it is in, and a person by their numeric ID typed whole.
- **Whoever is not let in** is told so where only they see it; in a Telegram group, and to a mention in a Discord server, the bot says nothing. Either way the search then finds them. What they say where the bot reads along, the agents can read.
- **Whoever you remove** is refused from their next message on, and their scheduled runs no longer start. Neither do those of someone who was let in with a group, channel or server and has no access to it any more; in a Telegram group that hides its members, Wirebot can tell only as an administrator.

**Those let in share everything but the settings**: the agents and the accounts they are signed in to, the files, the history of the chats, the skills, the MCP servers and the schedules. They cannot change the settings or let anyone in: not with a command, not in the web app, and in Wirebot's Docker image not by asking an agent either, as the agents cannot change these themselves.

**What is not kept from them**: they use one machine and one bot with you, and an agent does for them what it does for you. Asked to, it can:

- read the history of every chat, yours included;
- read the providers' sign-ins and whatever tokens are in the agents' homes;
- write as the bot, to anyone and anywhere the bot can;
- change the shared skills and instructions and the agents' own settings files, by which your chats go too.

So let in only people you trust with all of it, and for anyone else run [another Wirebot](#several-wirebots). Without Wirebot's Docker image, or on [a kernel too old for it](#what-the-agents-cannot-reach), an agent can change the settings too, and who may use Wirebot: the log says so, and so does the Access page.

`TELEGRAM_ALLOWED_USER_IDS`, `SLACK_ALLOWED_USER_IDS` and `DISCORD_ALLOWED_USER_IDS` let people in from `.env`, by IDs with commas between them; `SLACK_ALLOWED_USER_IDS=*` is the whole workspace. The Access page shows them, and only `.env` changes them. The installer puts the owner there too, so whoever names another owner by hand takes the former one out of the list. An `.env` from before there were owners works as it is. The owner is then the first of these people, or where `SLACK_ADMIN_USER_IDS` or `DISCORD_ADMIN_USER_IDS` is set, the first of those who is also let in; these two mean nothing else any more. With `SLACK_ALLOWED_USER_IDS=*` and no admins there is no owner, and nobody can open the settings until you set `SLACK_OWNER_ID`.

## Sign in the providers

Each provider signs in its own way, to your own plan, and keeps its credentials in its home in the volume, so restarts and image updates need no new sign-in. Your first message to the bot asks which provider you use and signs it in. Later, a message to a provider that is not signed in offers its sign-in or a switch to one that is, and goes on once that is done. `/login codex` or `/login claude` signs one in any time. Only the owner can sign providers in and out, in a private chat with the bot:

- **Codex** signs in to your ChatGPT plan with a device code: open the link, enter the code shown.
- **Claude** signs in to your Claude plan: open the link, sign in, and paste the code it shows back into the chat.

`/status` shows each provider's account to the owner in a private chat, and `/logout <provider>` signs one out. To use API keys instead, set the provider's own variable in `.env` — `CODEX_API_KEY` (or `OPENAI_API_KEY`) for Codex, `ANTHROPIC_API_KEY` for Claude — and recreate the container.

Voice messages are transcribed through Codex's ChatGPT sign-in, by ChatGPT's dictation service, whichever provider the chat is on. The agent gets the words with the recording; without a ChatGPT sign-in, the recording alone.

## Providers and models

A chat works with one provider at a time. `/model` lists every provider's models; choosing one of the chat's own provider changes the model in place, and choosing another provider's moves the chat there. `/model claude`, `/model claude opus` or `/model opus` choose by name.

A chat belongs to no provider. The one you move it to gets, with your next message, what was said in the chat and it has not seen, and what the other provider did for it. The whole of it, that is, up to 300,000 bytes, some 100,000 tokens: past that, the oldest of the work goes first and the oldest messages after it, and the provider is told which. When you come back to a provider, it goes on with the session the chat had there and gets what was said meanwhile. `/new` starts the chat afresh with the same provider and model.

A session is closed after ten minutes with nothing sent and nothing running, so it holds no provider process, and the provider opens it again where it was on its next use. After a restart each chat resumes its session the same way, with its model, effort and mode. If a provider has lost a session, the chat gets a new one with what was said in it.

What a restart, an update or a crash of Wirebot cuts short goes on by itself: a chat's turn, a scheduled run, a handed-over task. The provider is told to go on where it left off, and to check what may have taken effect before it repeats it. What you stopped with `/stop` stays stopped, and work that three restarts in a row have cut short is left until you write again. Work goes on only with the provider it was with: if that one is no longer run here, you are told instead. Commands the provider had left running in the background are not started again.

Wirebot keeps all that was said in each chat. A provider that is given only a part of it gets the whole in a file, which it can read and search.

**Settings → New chats** chooses the provider new chats start with, and each provider's starting values for the options it reports: model, reasoning effort, mode and so on.

### Read-only

`/readonly` keeps the agents of a chat from changing files, for a question, a review or a plan; sent again, it ends that. It works the same for every provider, and stays through `/new` and `/model`. An agent can still read everything, run commands with `sudo` and search the web: the kernel refuses what would change a file, as it does for [what the agents cannot reach](#what-the-agents-cannot-reach). The agent is told so.

- **Files can be written** in `/tmp`, `/var/tmp` and the provider's own folder (`/data/codex-home` or `/data/claude-home`), which holds its sessions and settings. A build or a test that writes into the project fails, and so does a tool that keeps a cache in the home directory: the agent has to run it on a copy in `/tmp`, with its cache there.
- **Not kept from the agent**: a file's owner, permissions and dates; the network; what other programs change for it, such as a database or a service that runs; and the messengers' APIs.
- **The session is another one**: a session is read-only or not for good, so the chat goes on in a second one, told what was said, as when it moves to another provider. Coming back, it is in the first one again. Neither can be switched to while something runs in the chat.
- **Memory**: the read-only sessions of a provider run in a process of their own, some 300 MB for Codex. It ends five minutes after the last of them closes.
- **Tasks** a read-only agent hands over are read-only too. Any agent can hand over a read-only one (`read_only`).
- **Scheduled runs**: one that starts a new session is read-only when its chat is at the time. One that revisits a session of the chat has that session's rights, whatever the chat has now.

It needs Wirebot's Docker image. Elsewhere, choose one of the provider's own modes.

### Handing a task to another agent

An agent can hand a task to another agent, or to itself on another model or effort. A task is an ordinary session of that agent, with every tool it has — files, commands, MCP servers — in your settings for that agent, or with the model, options and mode the task names. A task's mode is never wider than the mode of the agent that hands it over, or that writes to it again. `agents` lists the agents, whether each is signed in, and the models, options and modes a task can choose.

`delegate_task` returns at once, and the agent goes on with its own work. When the task ends, its last message comes back to that agent whole, as a new message in the chat, and the agent tells you what matters. It can write to the same task again (`task_id`), while it works or after: the task goes on with all it knows. `task_status` shows what a task is doing: when it started, how many steps it has taken, and the ten latest, each cut to 1,000 characters, with the time of each. Without a task's id it lists the chat's tasks: all that work, and the ten that ended last. `task_cancel` stops one. Tasks are kept in the volume, and one that a restart of Wirebot cuts short goes on after it. If you moved the chat to another provider meanwhile, that one gets the result.

The task works out of sight: you asked one agent, and it comes back to you with what the other did or found. Only the task's questions and permission requests reach your chat, saying whose they are, and `/stop` there stops it too, with whatever it handed on.

When you say that you want to watch a task work, or to talk to its agent yourself, it runs in a chat of its own instead, named after the agent and the task (`start_in_chat`, which takes the chat to open it in, by the id the messenger's API gives it): a new topic in Telegram (in a group with topics where the bot may manage them, or in your private chat with it once topics are on for the bot in BotFather), or a new thread in a Slack or Discord server channel. It opens with the task as it was handed over; you follow the work and answer its questions there, and can go on talking to that agent afterwards.

The agents' own subagents (Claude's Task tool, Codex's subagents) work as before; `delegate_task` is for what they cannot do: another agent, model or effort.

### The messengers' own APIs

An agent works with a messenger through the messenger's own Bot API, which models know well, with the bot's rights: it reads a thread or a channel when more of the conversation would help, writes to other chats and people, sends files and reacts. Wirebot gives every agent a local address for each connected messenger that puts the bot's token in, `WIREBOT_TELEGRAM_API`, `WIREBOT_SLACK_API` and `WIREBOT_DISCORD_API`, each with a token of its own for that address (`WIREBOT_TELEGRAM_TOKEN`…), on ports 8788, 8789 and 8790 of `127.0.0.1` (`WIREBOT_API_PORT` moves them; a second Wirebot on the same host's network needs ports of its own here too). The agents' environment holds these, not the bot's real tokens. In the container the real ones are [out of their reach](#what-the-agents-cannot-reach) too, unless you use a `--local` Telegram server, which names the token in its file paths (see Telegram). Each message comes to the agent with its ids in that API, the chat's, the message's and its author's, and a session is told those of the chat it began in, so that a scheduled run knows its own. The bundled `wirebot-messengers` skill says the rest.

What an agent may do there is all the bot may do. The address passes every call on but two, Telegram's `getChatMenuButton` and `setChatMenuButton`: the button beside the message field is the owner's way into the settings.

Only Wirebot reads the bot's stream of incoming updates. Every event it receives is copied, as it comes, to `/data/events/<messenger>.jsonl`, a JSON line each, marked `to_wirebot` when Wirebot took it as its own (a message it gave to a session, a press of its own button), so that scripts can follow a chat, as many at once as you like, without taking anything from Wirebot: “watch #alerts and DM me when someone mentions me” works. Each file holds up to 50 MB before it is renamed `<messenger>.jsonl.1`, so the two keep about 100 MB per messenger. On Telegram, whose API keeps no history, the file is also the only record of what the bot saw. Of the commands and presses that are Wirebot's own, the copy leaves out what answers them: Slack's `response_url`, `response_urls` and `trigger_id`, the pressed `message` and the button's `url`, and a Discord interaction's `token`.

A long-running script is kept up in the container by `runsvdir` (runit), which Wirebot starts: a directory `/data/services/<name>/` with an executable `run` in any language runs as long as Wirebot does, again after a restart or an image update, and again when it exits. The agents know how; `sv status /data/services/<name>` shows one.

## Shared skills, instructions and MCP servers

Skills, instructions and MCP servers are configured once, and every agent has them:

- **Skills** — put a skill in `/data/shared/skills/<name>/SKILL.md`. Wirebot links each into every agent's home, where it reads its own skills; a new session picks up a new skill. Wirebot's built-in skills (in the image) come first, and an agent's own skill of the same name wins over a shared one.
- **Instructions** — what `/data/shared/AGENTS.md` says goes into every session's system prompt. Each agent reads its own files as it always did, `CLAUDE.md`, `AGENTS.md` and the workspace's, and Wirebot writes none of them. A change reaches an open chat with your next message.
- **MCP servers** — **Settings → MCP servers** adds HTTP or stdio servers to every agent's sessions. Open chats take a change up at once, and one that is working as soon as it is done, with nothing it was told or set to lost.

## Talking to an agent

A message you send while the agent works goes to it straight away. The agent folds it into the work it is doing, or takes it right after; Wirebot marks it with 👀, and the reply follows your latest message.

In a group chat, a channel or a thread, the agent is told who wrote each message. It gets the messages addressed to the bot by the people [let in](#who-may-use-it); when what was said around one would help, it reads it from the messenger itself, or on Telegram, whose API keeps no history, from the copy of events.

### Questions and permission requests

An agent that needs a word from you asks in the chat, with buttons: a permission request with the options it offers, or a question with its answers. Take one, or simply write: your next message is the answer to a question. Written under a permission request, it refuses every request open in the chat and tells the agent what to do instead. A request of a task that works out of sight takes its buttons only.

In full access (`bypassPermissions`) Claude Code still stops some `rm` commands, such as one that deletes the folder its shell stands in. Wirebot does not ask you about those: it refuses them at once. The workspace itself, and what is above it, Claude cannot delete with `rm` even if you ask.

A question waits for as long as you need. `/stop`, `/new` and moving the chat to another provider withdraw it.

### Files

Files you send are saved under `.wirebot/attachments` in the workspace and named to the agent; images go as images to an agent that takes them.

An agent sends files as part of its reply: it names each on a line of its own, `<attach path="artifacts/report.pdf"/>`, which you do not see, and the reply arrives with its files, in one message wherever the messenger can show them so. A scheduled run's answer attaches files the same way. A path or a link in the text sends nothing. Only files in the workspace and in `/tmp` can be attached; images the agent generates come with a chat's reply by themselves, not with a scheduled run's answer. When a file could not be attached, you are told which and why; of a chat's reply, the agent is told too, with the next message.

## Commands

| Command              | Effect                                                                                   |
|----------------------|------------------------------------------------------------------------------------------|
| `/start`             | Show setup guidance and each provider's sign-in.                                         |
| `/new [message]`     | Close the session, with what it left running in the background, and start a fresh one with the same provider and model. Words after it, and files with it, are its first message: `/new fix the login bug`. |
| `/stop`              | Stop everything that runs in the chat: the agent's work with every command it started, also in the background, its tasks, a scheduled run, and a message still on its way. The next message goes on in the same session. |
| `/model [choice]`    | Choose the chat's provider and model (see [Providers and models](#providers-and-models)). |
| `/readonly [on\|off]` | Keep the chat's agents from changing files, or let them again (see [Read-only](#read-only)). |
| `/schedules`         | List the scheduled runs of every chat: when each runs, its next run, its state, its chat and its id. |
| `/status`            | Show the chat's provider and model, whether it is read-only, and whether each provider is signed in.              |
| `/help`              | Show the command list, with the chat's provider's own commands.                          |
| `/login [provider]`  | Sign a provider in.                                                                      |
| `/logout [provider]` | Sign a provider out.                                                                     |
| `/config`            | Open the settings (see [Opening it](#opening-it)).                                       |
| `/web`               | Get a one-use link that opens the web app in a browser.                                  |
| `/restart`           | Restart the providers. A turn that only waits for a person's answer ends; the others finish first. |

The last five are the owner's alone, in a private chat with the bot. Telegram and Discord list the commands in their own menus, in a group or a server only those that work there, and Telegram the last five to the owner alone. In Slack they are `/wirebot new` in a direct message and `@Wirebot /new` inside a thread.

Any other command goes to the chat's provider as written, so the provider's own commands — Codex's `/review`, Claude's `/compact`, a skill's `/name` — work as they do on your computer. In Discord's menu, `/agent` runs them.

## Telegram

In a private chat you see the agent think and write as it goes, and Telegram's Stop button does what `/stop` does. An album is one message to the agent. Captions, replies, forwards, polls, contacts, locations and checklists reach it as text.

In a group, tag the bot, reply to one of its messages or send a command: whatever else people say there starts no work, also in a topic the bot opened for a task. When the agent asks you something, your next message there is the answer, with no tag needed. The agent finds the rest of the talk in the copy of events when it needs it, as far as the bot sees it: bots start with Telegram's privacy mode on, and then get only what is addressed to them, so there a question is best answered with its buttons or a reply. To let the bot follow the conversation, turn privacy mode off in @BotFather (`/setprivacy`) and add the bot to the group again, or make it an admin there.

A reply and its files are one message: up to 50 photos, videos, GIFs, audio files and documents, with a picture where the text shows it. If Telegram refuses a file as a photo or video, it goes as a document; one that cannot go at all is named in the chat, and the text and the other files still arrive. Called as a guest in a chat it is not in, the bot can send text only.

Telegram's hosted Bot API lets a bot download files of up to 20 MB and send files of up to 50 MB. Of a larger file you send, the agent gets the name and the reason; a larger one of the agent's is named in the chat. Set `TELEGRAM_API_BASE` to a [local Bot API server](https://core.telegram.org/bots/api#using-a-local-bot-api-server) to remove the download limit and send larger files. In its `--local` mode, the path `getFile` answers with names the bot's real token, so the agents see it.

## Slack

Wirebot connects to Slack over [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode), so it needs no public URL. A direct message with the bot is one conversation; in channels the bot answers mentions in threads, and each thread is a conversation of its own. When what others said in the thread or the channel would help, the agent reads it through Slack's API. When the agent asks something, the question arrives with buttons, a menu or checkboxes; you can also just write your answer, in a thread without a mention too.

[docs/slack.md](docs/slack.md) walks through creating the Slack app from a manifest, collecting both tokens, and first steps.

## Discord

Wirebot connects through the Discord Gateway with [discord.js](https://github.com/discordjs/discord.js), so it needs no inbound webhook or public URL. Direct messages are ordinary conversations. In a server, mention the bot in a text channel and Wirebot opens a thread for the task; in that thread you write on without a mention. In a thread somebody else opened, mention the bot when you want it to act. When what people said around a message would help, the agent reads it through Discord's API. Nothing Wirebot writes pings anyone.

[docs/discord.md](docs/discord.md) covers the Developer Portal intent, invite permissions, user IDs, and first run.

## Scheduled runs

Ask the agent naturally, for example, “Every weekday at 9, check this project for failed CI runs”, “In two hours, remind Anna in Slack about the release”, “On the first Monday of the month, post the open issues to #team” or “Revisit this task every hour and tell me only if something changed”. Every chat session gets Wirebot's `automation_update` tool, and Wirebot stores each schedule with an explicit time zone. A schedule runs once, at the time given, or repeatedly by a rule. A single run leaves the list once its own turn has ended; if it failed, it stays, paused, with the reason, and runs again when you give it a new time. What a task it handed over brings back is posted after, a failure too.

The schedules are common to everyone [let in](#who-may-use-it). `/schedules`, the agents and the web app show those of every chat, each with the chat it speaks in, and anyone let in may have an agent change, pause or delete any of them. A run still works for the person who made the schedule, in its own chat, and only while that person is let in there. Sent in a group or in a Slack thread, `/schedules` shows the list to everyone there.

The web app's **Schedules** tab makes schedules that run once, at a day and time, or repeatedly: every so many minutes or hours, daily, on weekdays, weekly, or by an RRULE of your own. Existing ones can be edited, paused, resumed or deleted there.

Scheduled runs follow the [Codex Desktop scheduled-task model](https://developers.openai.com/codex/app/automations), which Wirebot has to build itself, as ACP has no scheduling:

- A cron run starts a fresh session for each occurrence, with the chat's agent. A heartbeat revisits the session in which it was created.
- A heartbeat waits for its chat to be quiet, as it continues one of the chat's sessions; a message sent meanwhile waits for it. A cron run has a session of its own and does not hold the chat up.
- A run's last message is posted in the schedule's chat, as **⏱ name** and the answer, once the run is done. A run with nothing to tell, such as one asked to tell only of something that did not happen, says so with the word `NO_REPLY`, and nothing is posted. A run that should write elsewhere, to other chats or people, does it through the messenger's own API, as its prompt says. If a run fails, or the agent stops it short, Wirebot says so in the schedule's chat; a run someone stopped, as with `/stop`, is not reported.
- Each schedule gets a small memory file under the workspace's `.wirebot/automations` directory, which the run reads and may update.

A run's answer does not change the chat's session: your next message still goes to the session you were using, and its agent gets the answer with it. The answer carries **Continue this run**, which switches the chat to the run's session when the conversation is idle.

Rules follow RFC 5545 in the schedule's time zone, through its clock changes, and are worked out by [rrule-temporal](https://github.com/ggaabe/rrule-temporal). `FREQ` goes from `MINUTELY` to `YEARLY`, with `INTERVAL`, `COUNT`, `UNTIL`, `BYMINUTE`, `BYHOUR`, `BYDAY`, `BYMONTHDAY`, `BYMONTH`, `BYSETPOS` and `WKST`. A rule that never comes due, or that takes too long to work out, is refused with the reason.

Wirebot must be running when work comes due: it does not wake a machine that is off. If it was down when runs were due, each schedule makes up for them with one run when Wirebot is back. A program that must keep running is a service under `/data/services` (see [The messengers' own APIs](#the-messengers-own-apis)). Wirebot keeps the latest 100 run records of each schedule.

## The web app

The web app is for the [owner](#who-may-use-it) alone. It has four tabs:

- **Settings**
  - **Access** — who else may use the bots: each messenger's owner and those let in, by name and picture, and a search for more.
  - **New chats** — the provider new chats start with, and each provider's starting values for the options it reports (model, reasoning effort, mode…). Each change saves at once; a chat's own `/model` overrides them for that chat.
  - **Providers** — each provider and its sign-in, and **Restart providers**, which does what `/restart` does.
  - **MCP servers** — HTTP and stdio servers for every provider's sessions, beside Wirebot's own.
  - **Remote session** — tells each session that you are remote, so that it sends no `localhost` links and opens no windows on the server. On by default; a change reaches open chats with the next message.
- **Skills** — the skills every agent shares, Wirebot's built-in ones and yours in `/data/shared/skills`: each one's `SKILL.md`, and its scripts, references, images and other files, to read.
- **Schedules** — every schedule of this Wirebot, with a pause switch, and an editor (see [Scheduled runs](#scheduled-runs)).
- **Usage** — each provider's usage limits as the provider reports them, with when each resets, checked again every minute while the tab is open.

The options come from the providers themselves, so a new model, effort level or mode appears without a Wirebot update. Everything else about a provider stays in its own configuration in its home.

### Opening it

- **Telegram**: press the **Settings** button beside the message field, which the bot shows to you alone. The app opens inside Telegram, and **Open in a browser** there signs your browser in.
- **Slack**: send `/wirebot web` in a direct chat with the bot, or `/wirebot config`.
- **Discord**: pick `/web` or `/config` from the menu of commands in a direct chat with the bot. Typed as a message, it cannot be answered with a link.

In Slack and Discord the link comes in an answer that only you see, not as a message: every agent reads the chat as the bot, and with the link it could open the settings. The link works once and expires in 5 minutes, and a new one invalidates the one before. After that the app's ordinary URLs work in this browser for 12 hours, in new tabs too. **Sign out** ends that, and restarting Wirebot ends it everywhere.

Wirebot checks that you are the owner when it gives a link, when it takes one, and at each request. Links keep their secret in the URL fragment, which is not sent in requests, and are exchanged for a Secure, HttpOnly, SameSite cookie. Inside Telegram the app signs in with Telegram's signed `initData`, and with a key that only your button's address has: Telegram signs that data for any page the bot opens, an agent's too. Serve the app over HTTPS and keep the links private.

Schedules are the same list whichever messenger you signed in from. New ones speak in your private conversation with its bot.

## Reactions

Wirebot marks with 👀 a message you send while the agent works, once the agent takes it into that work. An agent reacts to messages itself, through the messenger's API, where a reaction fits; a reaction can stand on its own, without a reply. Slack needs `reactions:write` for it; Discord, Add Reactions and Read Message History.

## Source development

Requirements: [Bun](https://bun.com) 1.5.0 or newer.

```sh
git clone https://github.com/sadfun/wirebot.git
cd wirebot
bun install
cp .env.example .env
bun run dev
```

Development commands:

```sh
bun run check      # typecheck + biome
bun run compile    # dist/wirebot and the agents' adapters beside it, for the platform they are built on
docker build .     # the release image
```

Source runs keep the agents' own sandboxes on — Codex's `workspace-write` and Claude's `acceptEdits` mode — and store state under `./.wirebot`. Nothing keeps an agent from the settings there, so [let in](#who-may-use-it) nobody you would not give the computer itself. A command that reaches a messenger's API may need an approval (Claude asks for one; Codex's Auto review grants most itself), and nobody answers a scheduled run's, so such a run may be unable to use the API, to read as to write; Wirebot still posts its last message. `bun install` brings the agents' adapters and CLIs. Compiled, `dist/wirebot` runs the adapters beside it, `dist/codex-acp` and `dist/claude-agent-acp`, and `CODEX_PATH` and `CLAUDE_CODE_EXECUTABLE` tell them where the CLIs are, as in the image. cloudflared and curl-impersonate come from PATH: without cloudflared or `PUBLIC_URL` there is no web address, and without curl-impersonate voice messages are not transcribed. `wirebot check` starts every agent and says whether it is signed in.

In the image, `docker/as-agent` keeps the agents from Wirebot: the container starts Wirebot with it, and so all that Wirebot starts. `docker/apart` keeps them from what is Wirebot's own in `/data`: Wirebot starts the agents and their services with it. `docker/sudo` is the agents' `sudo`, and `docker/start` prepares `/data` at each start. `docker/test-agents.sh <image>` tries to get through.

Messaging transports depend only on `src/core/channel.ts`; Telegram, Slack, and Discord implement the same contract. Agents depend only on ACP: `src/acp` is the client, and `src/agents/profiles.ts` says what ACP does not — which adapter runs an agent, where it keeps its home, and its defaults. Adding an ACP agent is one entry there and one dependency in `package.json`. An adapter is a program of its own, which `bun run compile` puts beside Wirebot's (`src/agents/adapter.ts`). Every session gets Wirebot's own MCP server, on localhost, with a bearer token of its own, so a tool knows which chat and session it acts for.

### End-to-end tests

`bun run e2e` runs Wirebot with the real agents, signed in as you on your computer, and a chat kept in memory in place of a messenger: chatting, a follow-up during a turn, switching models and agents and what each then knows, files, questions, a new MCP server, Wirebot's tools, tasks handed from one agent to the other, also over a restart, a group chat, permission requests, `/stop`, and a scheduled run. It uses the agents' own homes (`~/.codex`, `~/.claude`) in place — a copied sign-in would sign the original out — and puts back everything Wirebot changes there. It spends a few minutes of each subscription.

### Updating the agents

`package.json` names the exact versions of the agents' adapters, and `bun.lock` those of the CLIs. An override there runs a newer Claude Code than its adapter pins, for the models it adds; drop it once the adapter pins that one or a later:

```sh
bun run agents:update   # move the adapters to their latest releases
bun run e2e             # check them with the real agents
```

### Publishing a release

1. Update the version in `package.json`.
2. Run `bun run check` and `bun run compile`.
3. Push a matching tag such as `v0.2.0`.

The Release workflow verifies the tag, runs the checks, builds the `linux/amd64` and `linux/arm64` images, each on a machine of its own architecture, and pushes them to `ghcr.io/sadfun/wirebot` tagged with the version and `latest` (prereleases skip `latest`).

## Uninstall

```sh
docker compose down
```

After a [quick install](#quick-install), run that in `/opt/wirebot` and remove the updater too:

```sh
systemctl disable --now wirebot-updater && rm /etc/systemd/system/wirebot-updater.service
```

Removing the `wirebot-data` volume permanently deletes conversations, the agents' configuration and sign-ins, the workspace, and everything the agent installed into the persistent paths.

## License

Wirebot is released under the [MIT License](./LICENSE.md).
