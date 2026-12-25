# 🤖 Wirebot

Wirebot brings coding agents to your messenger: Codex and Claude, full agents you talk to from Telegram, Slack, or Discord, built on a transport layer designed so more messengers — and more agents — can follow.

Think of it as OpenClaw or Hermes Agent with a different philosophy:

* **The agents' own harnesses.** Wirebot runs Codex and Claude the way they run on your computer — the Codex CLI and the Claude Agent SDK — through their official [Agent Client Protocol](https://agentclientprotocol.com) adapters. Turns, tools, skills, approvals, sign-in and context compaction are the agent's own; Wirebot focuses on being a better **transport**.
* **One protocol for every agent.** Wirebot speaks ACP and nothing else, so adding an ACP agent is one entry in a table, and each agent's models, modes and commands show up on their own.
* **Configured once, seen by all.** Skills, instructions and MCP servers are set up once and every agent loads them its own native way. A chat can switch agents with `/model`, and the agents can read what was said with the others and ask each other for a second opinion.

Out of the box:

* **Rich Telegram I/O** — photos and files in both directions, voice messages with automatic transcription, forwarded and replied-to context, polls and other structured messages.
* **Slack over Socket Mode** — direct messages, channel threads, approvals, files, commands, and scheduled runs without a public webhook.
* **Text-only Discord** — direct messages, isolated server threads, streaming, approvals, commands, settings, and scheduled runs with no public endpoint.
* **A real agent experience** — streamed replies and thinking, interactive approvals, persistent sessions, private conversations, and guest mentions.
* **Every provider, every model** — pick the provider and model for each chat with `/model`, and the defaults for new chats in Settings.
* **Scheduled runs** — describe an automation in plain language and Wirebot keeps it running, following Codex Desktop's scheduled-task model.
* **Settings Mini App** — an authenticated web app, in Telegram and in a browser, for the defaults of new chats, MCP servers, skills, schedules, and each provider's usage limits.
* **Pinned agents** — each release pins the agents' adapters and CLIs (`agents/bun.lock`), so nothing depends on a global installation.

## Deployment

### Quick install

On a fresh Linux server (x86_64 or arm64), one command sets everything up:

```sh
curl -fsSL https://raw.githubusercontent.com/sadfun/wirebot/main/install.sh | sudo sh
```

The wizard takes about five minutes and is safe to re-run. It:

1. Installs the latest Docker Engine if the server has none.
2. Walks you through connecting Telegram, Slack, or Discord, and verifies every token against the messenger's API before using it. On Telegram it learns your user ID from a message you send the bot.
3. Optionally takes a (sub)domain for `PUBLIC_URL`, checks whether it points straight at the server or through Cloudflare's proxy, and offers to run [Caddy](https://caddyserver.com) next to Wirebot when nothing serves it yet: automatic HTTPS for a direct domain, or an origin that works with every Cloudflare SSL mode for a proxied one.
4. Writes `docker-compose.yml` and `.env` to `/opt/wirebot`, starts Wirebot, and waits for it to report healthy.
5. Registers `wirebot-updater.service`, which keeps Wirebot current without interrupting work (see [Updates](#updates)).

Then open the bot and say hello: Wirebot asks which provider you use and signs it in to your ChatGPT or Claude plan.

For unattended installs, pass `--yes` and give everything as flags or as the environment variables from the [configuration reference](#configuration-reference) (the environment keeps secrets out of the process list):

```sh
export TELEGRAM_BOT_TOKEN=123456:replace-me TELEGRAM_ALLOWED_USER_IDS=123456789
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
TELEGRAM_ALLOWED_USER_IDS=123456789
```

`TELEGRAM_ALLOWED_USER_IDS` is a comma-separated list. Messages from other accounts are ignored, including guest-mode mentions. Then:

For Slack instead, follow the [Slack connector setup](docs/slack.md) and set `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, and `SLACK_ALLOWED_USER_IDS`.

For Discord, follow the [Discord connector setup](docs/discord.md) and set `DISCORD_BOT_TOKEN` and `DISCORD_ALLOWED_USER_IDS`.

```sh
docker compose up -d
```

Open a private chat with the bot and start setup: send `/start` on Telegram or `/wirebot start` on
Slack and Discord. No API key is required: your first message asks which provider you use and signs
it in to your ChatGPT or Claude plan.

### The machine model

The container filesystem is the **image**: Ubuntu, the wirebot binary, the pinned agents, and a preinstalled toolset (git, python3, build-essential, ffmpeg, imagemagick, jq, ripgrep, and more). Updating Wirebot means pulling a new image and recreating the container — the image is never modified in place.

Everything personal lives in the **`/data` volume** and survives every update:

| Path                 | Contents                                                                          |
|----------------------|-----------------------------------------------------------------------------------|
| `/data/workspace`    | The agents' working directory (`WIREBOT_WORKSPACE`)                               |
| `/data/home`         | The agent user's home: dotfiles, SSH keys, git config, `~/.local`, caches         |
| `/data/usr-local`    | `/usr/local` is a symlink here: `make install`, static binaries, pip/npm prefixes |
| `/data/linuxbrew`    | `/home/linuxbrew` is a symlink here: an optional Homebrew installation            |
| `/data/codex-home`   | Codex's sign-in, `config.toml` and sessions (`CODEX_HOME`)                        |
| `/data/claude-home`  | Claude's sign-in, `settings.json` and sessions (`CLAUDE_CONFIG_DIR`)              |
| `/data/shared`       | Skills and instructions every agent sees (see [Shared skills](#shared-skills-instructions-and-mcp-servers)) |
| `/data/transcripts`  | What was said in each chat, with every agent, for the agents to read back         |
| `/data/*.json`       | Wirebot conversations, settings, and scheduled runs                               |

The agents run as an unprivileged user with passwordless sudo, so `apt-get install` works — but apt installs land outside `/data` and disappear on the next image update. The agents are told this contract in every session: one-off needs can use apt, while software worth keeping belongs in `/usr/local`, the home directory, or Homebrew. Popular missing tools are good candidates for the image itself; open an issue.

Inside the container the agents' own command sandboxes are off — Codex starts in its Full access mode (`sandbox_mode = "danger-full-access"`, and `INITIAL_AGENT_MODE=agent-full-access` for its adapter, which otherwise starts a session in Auto review whatever the file says) and Claude in the `bypassPermissions` mode — because the container boundary is the sandbox and the machine belongs to the agents. Codex's other modes run each command in its sandbox (bubblewrap), which Docker's default seccomp and AppArmor profiles keep from starting, so in them Codex asks before every command; for the same reason a task handed to Codex in the container cannot be read-only. Both files are the agents' own (`/data/codex-home/config.toml`, `/data/claude-home/settings.json`): Wirebot writes them once and never again, so edit them as you would on your computer. This also means anything with access to the container has access to everything in it, including the agents' credentials — treat the container and its volume like a personal machine.

### Updates

```sh
docker compose pull && docker compose up -d
```

State lives in the volume, so recreating the container is safe. Images are tagged `latest` and `X.Y.Z` on GHCR; pin a version tag if you prefer explicit upgrades.

The [quick install](#quick-install) automates this with `wirebot-updater.service`, a small systemd service running `/opt/wirebot/updater.sh`. Every hour it pulls the images named in `docker-compose.yml`. Once a newer one has arrived, it asks `/healthz` every minute whether Wirebot is working — the `busy` field is true while an agent works on something a chat or a scheduled run is waiting for — and recreates the containers after five idle answers in a row, so an update never cuts a running task short. Follow it with `journalctl -u wirebot-updater`; `systemctl disable --now wirebot-updater` turns it off. On a manual setup, [Watchtower](https://containrrr.dev/watchtower/) or your orchestrator can automate the pull instead.

### The web app URL

To expose the web app and Telegram Mini App, set a public HTTPS origin:

```dotenv
PUBLIC_URL=https://bot.example.com
```

and reverse-proxy that origin to the container's port 8787 (publish it in your compose file; the [quick install](#quick-install) can run Caddy for this), or leave `PUBLIC_URL` unset: Wirebot then opens a [TryCloudflare quick tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/) using the bundled pinned cloudflared. Quick tunnels are best-effort — the URL changes on every start and Cloudflare offers no uptime guarantee — so set `PUBLIC_URL` for a persistent deployment. Set `WIREBOT_TUNNEL=off` to never open a tunnel; without a tunnel or `PUBLIC_URL`, browser sign-in links and Telegram’s Settings button are unavailable, and Slack/Discord keep their in-chat settings picker. The HTTP app and health endpoint still run locally. The tunnel fallback works with any configured messenger, including Slack-only and Discord-only deployments.

### Configuration reference

| Variable                    | Default                    | Purpose                                  |
|-----------------------------|----------------------------|------------------------------------------|
| `TELEGRAM_BOT_TOKEN`        | connector-dependent        | Bot token from @BotFather                |
| `TELEGRAM_ALLOWED_USER_IDS` | connector-dependent        | Comma-separated numeric allowlist        |
| `SLACK_BOT_TOKEN`           | connector-dependent        | Slack bot OAuth token (`xoxb-…`)         |
| `SLACK_APP_TOKEN`           | connector-dependent        | Slack Socket Mode token (`xapp-…`)       |
| `SLACK_ALLOWED_USER_IDS`    | connector-dependent        | Member IDs, or `*` for workspace members |
| `SLACK_ADMIN_USER_IDS`      | unset                      | Members allowed to run global commands   |
| `DISCORD_BOT_TOKEN`         | connector-dependent        | Discord application bot token            |
| `DISCORD_ALLOWED_USER_IDS`  | connector-dependent        | Comma-separated Discord user snowflakes  |
| `DISCORD_ADMIN_USER_IDS`    | unset                      | Users allowed to run global commands     |
| `PUBLIC_URL`                | unset                      | Public HTTPS origin for the Mini App     |
| `WIREBOT_TUNNEL`            | `auto`                     | `off` disables the quick-tunnel fallback |
| `TELEGRAM_API_BASE`         | `https://api.telegram.org` | Alternate Bot API server for large files |
| `WIREBOT_AGENTS`            | every provider             | The providers to run, such as `claude,codex` |
| `WIREBOT_DATA_DIR`          | `/data` (container)        | Where Wirebot keeps its state            |
| `WIREBOT_WORKSPACE`         | `/data/workspace`          | The agents' working directory            |
| `CODEX_API_KEY`             | unset                      | OpenAI API key instead of a ChatGPT plan |
| `ANTHROPIC_API_KEY`         | unset                      | Anthropic API key instead of a Claude plan |
| `HOST` / `PORT`             | `0.0.0.0` / `8787`         | Mini App listener (container default)    |
| `LOG_LEVEL`                 | `info`                     | `debug`, `info`, `warn`, or `error`      |

Every variable Wirebot does not own reaches the agents' environment, so an agent's own settings, such as `OPENAI_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, work as they do on your computer. The messengers' tokens never reach the agents.

## Sign in the providers

Each provider signs in its own way, to your own plan, and keeps its credentials in its home in the volume, so restarts and image updates need no new sign-in. Your first message to the bot asks which provider you use and signs it in. Later, a message to a provider that is not signed in offers its sign-in or a switch to a provider that is, and a message sent while a sign-in waits is told where it waits. `/login codex` or `/login claude` signs one in any time, in a private chat with the bot, and only for an admin:

- **Codex** signs in to your ChatGPT plan with a device code: open the link, enter the code shown.
- **Claude** signs in to your Claude plan: open the link, sign in, and paste the code it shows back into the chat.

`/status` shows each provider's account to an admin in a private chat, and `/logout <provider>` signs one out. To use API keys instead, set the provider's own variable in `.env` — `CODEX_API_KEY` (or `OPENAI_API_KEY`) for Codex, `ANTHROPIC_API_KEY` for Claude — and recreate the container.

Voice messages use Codex's ChatGPT sign-in. Wirebot briefly shows a **Transcribing…** thinking block, sends the OGG recording to ChatGPT's Codex dictation service, and then sends the agent both the transcript and the original attachment. The pinned, checksum-verified browser-compatible HTTP transport is bundled in the image. Without a ChatGPT sign-in, voice messages reach the agent untranscribed.

## Providers and models

A chat works with one provider at a time. `/model` lists every provider's models; choosing one of the chat's own provider changes the model in place, and choosing another provider's moves the chat to a new session there. `/model claude`, `/model claude opus` or `/model opus` choose by name. `/back` returns to the previous session. A session is closed after ten minutes with nothing sent and nothing running, so it holds no provider process, and the provider opens it again where it was on its next use; after a restart, each chat resumes its own session the same way.

Wirebot keeps a transcript of each chat, so nothing is lost when a chat moves: every session gets tools to read and search what was said in the chat with any agent.

### Handing a task to another agent

An agent can hand a task to another agent, or to itself on another model or effort, as T3 Code's delegated tasks do: `delegate_task` starts it as a session of its own with every tool that agent has — files, commands, MCP servers — in your settings for that agent, or in its read-only mode when the task asks for it and the agent has one there (Codex has none in the container). `agents` lists the agents, whether each is signed in and can take a read-only task, and the models and options a task can choose. The call returns at once; when the task ends, its last message comes back to the agent that handed it over as a new message in the chat, and that agent answers there. `task_status` reads a task, and `task_cancel` stops one.

The task works out of sight: you asked one agent, and it comes back to you with what the other did or found. Only the task's permission requests reach your chat, saying whose they are, and `/stop` there stops it too. When you say that you want to watch a task work, or to talk to its agent yourself, it runs in a chat of its own instead, named after the agent and the task (`start_in_chat`, which takes the chat to open it in): a new topic in Telegram (in a group with topics where the bot may manage them, or in your private chat with it once topics are on for the bot in BotFather), a new thread in a Slack or Discord server channel. It opens with the task as it was handed over; you follow the work and answer its permission requests there, and can go on talking to that agent afterwards. The agents' own subagents (Claude's Task tool, Codex's subagents) work as before; `delegate_task` is for what they cannot do: another agent, model or effort.

An agent can also write to other chats: `chats` lists the chats Wirebot is in — every direct chat, group, channel and thread where someone has written to it, with who did, and the Slack and Discord channels the bot is a member of — and `send_message` posts to one as the bot, attaching workspace files the text links, as a reply does. People answer it as they answer the bot. The message is kept in that chat's transcript, so the agent there can read what was sent and from where; the history tools take a chat's id too. Any session of yours may write to any chat, without asking; a Telegram guest mention may not. The agents use Wirebot's tools without asking: Claude's sessions open with them allowed (`mcp__wirebot`), whatever its `settings.json` says, so a scheduled run, which has nobody to ask, can use them too. A new session after a switch is told which agent the chat was with.

**Settings → New chats** chooses the provider new chats start with, and each provider's starting values for the options it reports — model, reasoning effort, mode and so on. The choices come from the providers themselves, so a new model shows up without a Wirebot update. `/new` starts a fresh session with the chat's provider and model.

## Shared skills, instructions and MCP servers

Skills, instructions and MCP servers are configured once, and every agent sees them:

- **Skills** — put a skill in `/data/shared/skills/<name>/SKILL.md`. Wirebot links each into every agent's home, where it reads its own skills, so each loads them natively; a new session picks up a new skill. Wirebot's built-in skills (in the image) come first, and an agent's own skill of the same name wins over a shared one.
- **Instructions** — `/data/shared/AGENTS.md` becomes Codex's `AGENTS.md` and Claude's `CLAUDE.md`, unless the agent already has its own.
- **MCP servers** — **Settings → MCP servers** adds HTTP or stdio servers to every agent's sessions.

Each agent keeps everything else of its own — its models, modes, commands and configuration — and `/help` lists the commands of the chat's agent.

## Follow-up messages

A message you send while the agent works goes to it straight away. The agent folds it into the work it is doing, or takes it right after; Wirebot marks it with 👀, and the reply follows your latest message. `/stop` stops the agent's current work.

## Telegram commands

| Command            | Effect                                                                                 |
|--------------------|----------------------------------------------------------------------------------------|
| `/start`           | Show setup guidance and each provider's sign-in.                                       |
| `/new`             | Start a fresh session with the chat's provider and model.                              |
| `/back`            | Return to the previous session.                                                        |
| `/stop`            | Stop the chat's running work, a scheduled run's included.                              |
| `/model [choice]`  | Choose the chat's provider and model (see [Providers and models](#providers-and-models)). |
| `/schedules`       | List your scheduled runs and their next execution times.                               |
| `/status`          | Show the chat's provider and model, and whether each provider is signed in.            |
| `/login [provider]` | Sign a provider in, in a private chat (admins only).                                  |
| `/logout [provider]` | Sign a provider out, in a private chat (admins only).                               |
| `/web`             | Get a one-use link to sign in to the browser app (private chats, admins only).         |
| `/config`          | Open the authenticated settings Mini App in a private chat.                            |
| `/restart`         | Restart the providers once their running work finishes.                               |
| `/help`            | Show the command list, with the chat's provider's own commands.                        |

Any other command goes to the chat's provider as written, so the provider's own commands — Codex's `/review`, Claude's `/compact`, a skill's `/name` — work as they do on your computer.

Messages that are not commands go to the chat's agent. Telegram voice messages are transcribed first, while their original OGG files remain available to the agent. Photos and supported image files are sent as images to an agent that takes images, and as files to one that does not. Videos, other audio, documents, animated stickers, and other binary files are downloaded under `.wirebot/attachments` in the workspace and passed as local paths; captions, replies, forwards, polls, contacts, locations, checklists, and Telegram-only structures are preserved as concise text context. The agent's thinking drives Telegram's thinking indicator, its answer drives the draft, and its permission requests and questions become inline choices.

Every session also gets connector-derived application context in its system prompt: it tells the agent that the user is remote (so host-local browser windows and `localhost` links are not user-accessible) and identifies the Wirebot container. The agents load the bundled `wirebot-runtime` skill when persistence or installation details are relevant.

In the other direction, Wirebot uploads images the agent generates and regular workspace files explicitly linked in the final answer. JPEG and PNG images, GIF animations, MP4 videos, and MP3 or M4A audio use Telegram's native media methods; everything else is sent as a document. Native-media failures retry as documents, individual upload failures remain visible, and Wirebot snapshots canonically validated files before upload. Markdown links are limited to the configured workspace. Ordinary source edits, code examples, arbitrary paths, and unlinked files are never uploaded automatically.

Telegram's hosted Bot API only allows bots to download files up to 20 MB and upload general files up to 50 MB. Wirebot still forwards the file metadata and a clear limitation notice when a download or upload is unavailable. Set `TELEGRAM_API_BASE` to a [local Bot API server](https://core.telegram.org/bots/api#using-a-local-bot-api-server) to remove the download limit and support larger uploads.

## Slack connector

Wirebot can additionally bridge the agents into Slack over [Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode) — no public URL required. Direct messages stream progress like the Telegram private chat; in channels the bot answers mentions in threads, with each thread acting as its own conversation. Approvals arrive as buttons, files flow in both directions, and commands are available as `/wirebot <subcommand>` (Slack reserves bare `/new`-style messages for its own slash-command system). `@Wirebot new` in a thread, or `new` in the bot DM, starts a fresh session for that conversation and replays the messages before the restart into the next turn as plain-text context. A scheduled run created from Slack writes to the channel or thread it was created in, unless its prompt names other chats.

Set `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, and `SLACK_ALLOWED_USER_IDS` together to enable it. [docs/slack.md](docs/slack.md) walks through creating the Slack app from a pasteable manifest, collecting both tokens, and first steps. Admins can open the full web app using `/wirebot config` or `/wirebot web` in a bot DM. No Telegram account is needed.

## Discord connector

Wirebot connects through the Discord Gateway with [discord.js](https://github.com/discordjs/discord.js), so it needs no inbound webhook or public URL. Direct messages are ordinary conversations. In a server, mention the bot in a text channel and Wirebot creates a dedicated public thread when Discord permissions allow it; subsequent messages in that bot-owned thread need no repeated mention. Mentions inside existing threads keep that thread as the conversation boundary. Native `/wirebot` commands, streamed progress, approval buttons, interactive settings in DMs, and scheduled runs all use the same persistent sessions as the other connectors.

The connector is deliberately text-only. It does not download Discord attachments, stickers, or polls, and it never uploads generated files; both inbound and outbound omissions are stated in the conversation. Model-authored mentions and link previews are suppressed on every outbound create and edit. Set `DISCORD_BOT_TOKEN` and `DISCORD_ALLOWED_USER_IDS` together to enable it, then follow [docs/discord.md](docs/discord.md) for the Developer Portal intent, invite permissions, user IDs, and first run.

## Scheduled runs

Ask the agent naturally, for example, “Every weekday at 9, check this project for failed CI runs”, “Revisit this task every hour and tell me only if something changed”, “In two hours, remind Anna in Slack about the release” or “Every Monday, post the open issues to #team”. Every chat session gets Wirebot's `automation_update` tool, and Wirebot stores each schedule with an explicit time zone and a first run (`start_at`, the next minute when not given), so a schedule can start later or run once. `/schedules` lists them.

The Mini App's **Schedules** tab lists every schedule owned by the authenticated user, including schedules created in other topics. It can create fresh-session schedules with friendly minute, hourly, daily, weekday, and weekly presets or a custom RRULE; existing schedules can be edited, paused, resumed, or deleted with revision checks and confirmation for destructive actions.

The recurrence engine accepts a bounded RRULE subset covering minutely, hourly, daily, and weekly schedules. It rejects multi-line, unusually dense, or computationally expensive rules instead of allowing schedule evaluation to stall the bridge.

Scheduled runs follow the [Codex Desktop scheduled-task model](https://developers.openai.com/codex/app/automations):

- A cron run starts a fresh session for each occurrence, with the chat's agent. A heartbeat revisits the session in which it was created.
- A heartbeat waits for its chat to be quiet, as it continues one of the chat's sessions; a message sent meanwhile waits for it. A cron run has a session of its own and does not hold the chat up.
- Nobody reads a run's answer. A run tells people what it has to with `send_message`: in the chat the schedule belongs to, or in the chats and to the people its prompt names. When it has nothing it was asked to tell, it sends nothing. If a run fails, or the agent stops it short, Wirebot says so in the schedule's chat; a run the chat stopped with `/stop` is not reported.
- Each schedule gets a small durable memory file under the workspace's `.wirebot/automations` directory, which the run reads and may update.

A run's messages do not change the chat's session: your next message still goes to the session you were using, and its agent can read what the run sent in the chat's transcript. A run's message in its own chat carries **Continue this run**, which switches the chat to the run's session when the conversation is idle; `/back` returns to the previous session.

Scheduling and delivery state use opaque provider references rather than provider-specific message or chat fields. Telegram, Slack, and Discord each define their own destination and message identifier formats without changing the scheduler.

Wirebot retains the latest 100 run records for each schedule so local state stays bounded. Since there is no systemd in the container, processes the agent starts do not survive restarts — scheduled runs are the supported way to re-establish or monitor long-lived work.

The service must be running when work becomes due; this is not a cloud scheduler and it does not wake a powered-off machine.

### The one custom-harness exception

Wirebot's design rule is to use the agents' own behavior instead of building a custom agent harness. The scheduled-runs engine is the one exception, because ACP has no scheduling and Codex Desktop implements it in its host application rather than in the agent. Wirebot mirrors that approach: the host claims due work, applies foreground priority, keeps each run's record, and asks the agent to work in an ordinary session, which says what it has to with `send_message`.

## Web app and Telegram Mini App

Open `https://your-wirebot-origin/app` in a normal browser. Settings, Skills, Schedules, and Usage have bookmarkable URLs at `/app/settings`, `/app/skills`, `/app/schedules`, and `/app/usage`, and so do their detail pages: `/app/settings/new-chats`, `/app/settings/providers`, `/app/settings/mcp`, `/app/settings/remote`, `/app/skills/<name>`, `/app/schedules/<id>`, and `/app/schedules/new`; `/` and the existing `/miniapp` URL work too. Wide browsers (900px and up) use a left rail that lists the Settings pages with their current values, and open Skills and Schedules as a list beside the detail. Phones use bottom navigation on the four tab roots; sub-pages drop the tab bar in favor of a back link. The app has its own light and dark palette, not Telegram's theme: in a browser it follows the system preference, and inside Telegram the client's light or dark mode, painting Telegram's header and background to match. Mobile layouts support safe areas, dynamic viewport height, readable form controls, and pinch zoom.

For browser sign-in, send `/wirebot web` (or `/wirebot config`) in a private Slack or Discord bot chat; Telegram users can send `/web`. The bot replies with a private, one-use link that expires in 5 minutes. Open it in your preferred browser. Requesting a new link invalidates your previous unused link. After signing in, ordinary URLs work for 12 hours, including across reloads and new tabs. **Sign out** revokes that browser session; restarting Wirebot invalidates all links and sessions.

Browser access follows the connector's bot-admin policy, not Slack workspace or Discord server roles: `SLACK_ADMIN_USER_IDS` and `DISCORD_ADMIN_USER_IDS` restrict access when configured, and otherwise every authorized user is an admin. All Telegram allowlisted users are admins. The server rechecks authorization when issuing links, exchanging them, and using a session (Slack workspace membership uses its existing 10-minute cache). Link secrets live in URL fragments, are removed from the address bar on load, and are exchanged for Secure, HttpOnly, SameSite cookies. Serve the public app over HTTPS and keep login links private. Browser auth uses no Telegram SDK, localStorage, or third-party authentication service.

Schedules retain the signed-in messenger identity: you see schedules owned by that account, and new schedules use the private conversation from which you requested the link. Accounts on different messengers are separate identities.

The Mini App is pinned to the bot's **Settings** menu button when its public URL is available; `/config` remains an equivalent entry point. At startup Wirebot reconciles both Telegram's default button and each allowlisted private chat, so a stale chat-specific command-menu override cannot hide the Mini App. It uses source-owned UI components styled with Tailwind and authenticates Telegram launches using signed `initData` from allowlisted users. Its tab bar has **Settings**, **Skills**, **Schedules** for owner-scoped schedule management, and **Usage**: each agent's usage limits as the agent reports them, with when each resets, checked again every minute while the tab is open. The Skills screen is a searchable list of the skills every agent shares: Wirebot's built-in ones and yours in `/data/shared/skills`. Opening a skill shows its `SKILL.md` instructions on one tab and, on the other, a read-only browser for bundled scripts, references, images, and other files (desktop shows the file tree beside the instructions). Schedules are rows with a pause switch; opening one edits it, and deleting lives inside the editor. Skill paths remain confined to that skill's directory, and oversized files are not loaded into the browser.

Inside Telegram, nested Mini App screens use the native header back button; ordinary browser
rendering keeps the in-page back controls. Every multiline input can open a focused full-screen
editor with a local draft and explicit Apply action. Unsaved Settings and Schedule drafts are
protected on back navigation, tab changes, browser unload, and Telegram Mini App close.

The Settings tab opens as a list of the pages below with their current values.

- **New chats** — the provider new chats start with, and each provider's starting values for the options it reports (model, reasoning effort, mode…). Each change saves at once; a chat's own `/model` overrides them for that chat.
- **Providers** — each provider and its sign-in, and **Restart providers**: each provider restarts once its running work finishes, and open chats pick up changed MCP servers and instructions in their next session.
- **MCP servers** — HTTP and stdio servers Wirebot's sessions get with every provider, beside Wirebot's own.
- **Remote session** — the default-on context that tells each session the user is remote. Turning it off stops Wirebot from adding its connector-aware instructions to new sessions.

Nothing here is a catalog of Wirebot's: the providers report their options over ACP, so a new model, effort level or mode appears without a Wirebot update. Everything else about a provider stays in its own configuration in its home.

If an agent's process exits on its own — for example the kernel OOM-killer takes it out — Wirebot starts it again on its next use and resumes the chats' sessions where they were.

### Message reactions

Every session gets Wirebot's own MCP server, on localhost, with a bearer token of its own, so a
tool always knows which chat and session it acts for; no message identifiers are added to prompts.
Its `react_to_last_message(reaction)` tool targets the latest message the agent is answering.
The default messenger context encourages the agent to react when it fits the conversation.
Empty answers send no reply, so a reaction can stand on its own. Slack and Discord delete their
progress message when the turn ends and post any answer as a new message.
Tool approvals are the agent's own: its permission requests use the messenger's buttons with the
options the agent offers. A follow-up the agent takes in becomes the new target. Scheduled runs
and calls after the agent finished have no reaction target.

Reactions add the bot's emoji on Slack and Discord, and replace its single reaction on Telegram.
Unsupported emoji and missing permissions return a tool error without substituting another emoji.
Standard shortcodes use the bundled Emoji Mart Unicode 15 names and aliases (for example
`:thumbsup:`, `:heart:`, and `:thumbsup::skin-tone-4:`); Unicode emoji can also be passed directly.
Custom reactions accept Slack workspace `:names:`, Discord server `:names:` or `<:name:id>`
(`<a:name:id>` for animated emoji), and Telegram `:custom_emoji_123456789:` when that chat permits it.
Slack requires `reactions:write`; Discord requires Add Reactions and Read Message History.

## Source development

Requirements: [Bun](https://bun.com) 1.4 or newer.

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
bun run compile    # single-file executable in dist/wirebot
docker build .     # the release image
```

Source runs keep the agents' own sandboxes on — Codex's `workspace-write` and Claude's `acceptEdits` mode — and store state under `./.wirebot`. They install the pinned agents on first start (`agents/bun.lock`, run by Wirebot itself as Bun); cloudflared and curl-impersonate are invoked from PATH, where the container image bakes the pinned builds. Without cloudflared (or `PUBLIC_URL`) the quick tunnel is skipped, and without curl-impersonate voice messages are forwarded untranscribed. The compiled executable embeds the app version, the agents' pins, and bytecode with maximum optimizations; Mini App assets and the agents are baked into the image alongside it. `wirebot check` starts every agent and says whether it is signed in.

The handwritten application is strict TypeScript. Messaging transports depend only on `src/core/channel.ts`; Telegram, Slack, and Discord implement the same contract. Agents depend only on ACP: `src/acp` is the client, and `src/agents/profiles.ts` says what ACP does not — which adapter runs an agent, where it keeps its home, and its defaults. Adding an ACP agent is one entry there and one line in `agents/package.json`.

### End-to-end tests

`bun run e2e` runs Wirebot with the real agents, signed in as you on your computer, and a chat kept in memory in place of a messenger: chatting, a follow-up during a turn, switching models and agents, Wirebot's tools, a task handed from one agent to the other, permission requests, `/stop`, restarts, and a scheduled run. It uses the agents' own homes (`~/.codex`, `~/.claude`) in place — a copied sign-in would sign the original out — and puts back everything Wirebot changes there. It spends a few minutes of each subscription.

### Updating the agents

The agents' adapters and CLIs are pinned in `agents/package.json` and `agents/bun.lock`, apart from Wirebot's own dependencies:

```sh
bun run agents:update   # move the pins to the latest releases
bun run e2e             # check them with the real agents
```

### Publishing a release

1. Update the version in `package.json`.
2. Run `bun run check` and `bun run compile`.
3. Push a matching tag such as `v0.2.0`.

The Release workflow verifies the tag, runs the checks, builds the `linux/amd64` and `linux/arm64` images, and pushes them to `ghcr.io/sadfun/wirebot` tagged with the version and `latest` (prereleases skip `latest`).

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
