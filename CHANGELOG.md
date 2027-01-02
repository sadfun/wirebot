# Changelog

All notable changes to Wirebot are documented in this file.

## [0.7.0-beta8] - 2027-01-02

To go back to 0.7.0-beta7 or older after the update, copy the data first: an older version does not open it once this one has.

### Added

- **Bot mode**: under **Settings → Communication mode** you choose whether new sessions show all the agent does, as before (**Thread mode**), or only what it writes to you itself, in short messages like a teammate's (**Bot mode**). The agent sends them with a tool, `send_to_user`, with files where it has any, and in Telegram and Discord without a sound when it can wait; there the bot is shown typing until it has answered you. An open chat changes with `/new`.

### Changed

- A task's last message comes back to the agent that handed it over with the names of the files it sent. One that answered with a file alone was said to have left no message.

## [0.7.0-beta7] - 2027-01-02

Wirebot is simpler inside: about a seventh less code for the same features. To go back to 0.7.0-beta6 or older after the update, copy the data first: schedules made since would not run there, and work that was cut short would not go on.

### Added

- `/config` asks in the chat which setting to change whenever the web app has no address, in Telegram too.

### Changed

- An answer waits for a messenger that is away, for about a minute. One that could not be delivered at all is recorded as failed, and the chat is told once the messenger answers.
- **Telegram**: a message sent after a file waits until that file is downloaded, as in Slack and Discord; in groups nobody waits for another's file. `/stop` and `/new` do not wait.
- **Telegram**: the draft and its **Stop** button stay on the screen while a tool runs for long. They used to vanish after 30 seconds.
- Files that could not be attached are named in the same words in Telegram, Slack and Discord. In Slack the line comes after the answer, and when Slack refuses one file of several, all of them do.
- A changed MCP server reaches an open chat with its next message.
- **Web app**: **Schedules** follows what changes in a chat. While you edit a schedule, whatever you did not touch follows too, and if it was changed meanwhile, saving again puts only your changes over it.
- **Web app**: about a sixth smaller to load. A page left open in Telegram over this update has to be closed and opened again.
- **Schedules**: to pause or resume one no longer makes another's open edit of it be refused.
- When restarts keep cutting work short, its chat is told that it no longer goes on by itself.
- `.env.example` works with Docker as it is copied.

### Removed

- **Installer**: `--telegram-user-ids`, `--slack-user-ids` and `--discord-user-ids`. Name the owner with `--telegram-owner-id`, `--slack-owner-id` or `--discord-owner-id`; an `.env` of 0.6 is still understood.
- `TELEGRAM_POLL_TIMEOUT`, which no document named.

### Fixed

- A schedule changed, paused or deleted just as it comes due no longer runs as it was, and a run is not worked twice when its end could not be recorded.
- A heartbeat with a model or effort of its own keeps it also when a task it handed over comes back, and the chat then gets all its own options back.
- A task that two people in a group wrote to ends and is reported. A stopped task keeps its last words, and one whose follow-up is refused keeps its earlier answer.
- What you write after `/new` no longer reaches the old session when the new one cannot be opened, unless it waits for a sign-in.
- `/stop` and `/new` take back a message that waits for a sign-in too.
- A file sent before the agent asked something is no longer taken as the answer when its download ends later, and a large file on a slow connection is no longer given up while it is still coming.
- Progress appears even when its first message could not be posted, and **Continue this run** always stands under the end of a run's message.
- **Telegram** and **Discord**: names of files in Cyrillic, Chinese and other scripts reach the agent whole. In every messenger a name keeps nothing that a shell would run.
- **Discord**: when Wirebot stops, its chats are told, and no progress message stays behind. Long code blocks and tables stay whole when an answer takes several messages.
- **Slack**: an answer can no longer call `@channel`, a group or a person from text that only looks like code. A channel named in a message reaches the agent by its name.
- **Web app**: a malformed request no longer ends Wirebot, sign-in or not. A refusal by a proxy in front of it is said as one.
- **Web app**: what you wrote stays when the schedule it is for ends, when the sign-in does, and when Escape closes the full-screen editor by mistake. A refused save is shown where you can see it, on a phone too.
- **Web app**: a value too long for its row ends in "…" instead of losing its beginning, long text no longer runs under the button that opens a field full screen, and refused headers, arguments and environment of an MCP server are marked red.
- **Read-only chats**: an agent can no longer write to other folders through a link in place of `/var/tmp`.
- **Installer**: a run that stops half-way leaves your installation as it was; the next start could be without HTTPS. Changing the owner no longer leaves the former one let in by a line of `.env`. With Slack open to the whole workspace and no admins named, it asks who the owner is.

## [0.7.0-beta6] - 2027-01-02

### Added

- **Telegram**: **Choose people…** and **Choose a group…** under **Settings → Access** open Telegram's own window with your contacts and groups, and let in whom you choose there, up to 10 people at once. They need a Telegram app with Bot API 9.6; in an older one, and in the browser, the buttons are not there. They were in 0.7.0-beta4, and beta5 went without.

### Changed

- The search under **Settings → Access** shows whom it finds right below the field, people, channels and servers apart, and says whom each lets in. The arrow keys and Enter work in it.
- Whoever you take off the list stays in sight, with **Undo**, until you leave the page. A Telegram group shows how many members it has.

## [0.7.0-beta5] - 2027-01-02

### Added

- **Access**: each messenger's bot has one owner and answers them alone, until they let others in under **Settings → Access**: a person, everyone in a Telegram group, in a Slack channel or the whole workspace, on a Discord server or in one of its channels. People and places come up by name as you type. See [Who may use it](README.md#who-may-use-it).
- Whoever writes to the bot and is not let in is told so.
- The installer asks for your own ID in each messenger, or takes it as `--telegram-owner-id`, `--slack-owner-id` and `--discord-owner-id`.

### Changed

- `TELEGRAM_OWNER_ID`, `SLACK_OWNER_ID` and `DISCORD_OWNER_ID` name the owners in `.env`. Only they reach the settings: the web app, `/config`, `/web`, `/login`, `/logout` and `/restart`. Without them the first of `…_ADMIN_USER_IDS`, or else of `…_ALLOWED_USER_IDS`, is the owner, and the others on the list stay let in, but no longer reach the settings.
- **Docker**: the agents cannot change Wirebot's database any more, with `sudo` neither, so nobody you let in can have one change the settings or who may use Wirebot. The database moves to `/data/wirebot`: copy the volume first if you may want to go back to an older version. Nor can agents change `/data/events`, `/data/records` and `/data/outbound`, or make a file or a folder directly in `/data`.
- **Slack** and **Discord**: only you see the sign-in link to the web app. In Discord, pick `/web` or `/config` from the menu. In Telegram it cannot be forwarded.
- The installer, run again, keeps the image it finds until you name another with `--image`. It used to go back to `latest`, which is older than a beta.
- This replaces the access of 0.7.0-beta4 by a smaller one, which keeps its settings and its list. Choosing people in Telegram's own window and **Open in a browser** are gone.

## [0.7.0-beta3] - 2027-01-01

### Added

- The installer puts several Wirebots on one server: each `--dir` is one of its own, with its own container, volume, updater and port. It used to take the first one's over. See [Several Wirebots](README.md#several-wirebots).

### Changed

- **Docker**: the agents work in `/data/workspace`, and no longer in `/data/workspace/default`. Nothing moves by itself: what 0.6 kept there stays there.

### Removed

- **Workspaces**, `/workspace` and **Settings → Workspaces**, which came with 0.7.0-beta1: run [several Wirebots](README.md#several-wirebots) instead.

## [0.7.0-beta2] - 2026-12-31

### Changed

- The username suggested for a workspace's new Telegram bot keeps the word `wirebot` whole: `@anna_wirebot` makes `@anna_work_wirebot`, not `@anna_wire_work_bot`.

### Removed

- **Docker**: **Isolate workspaces** and `WIREBOT_ISOLATION`. Workspaces share one system, and an agent that may change it, with `sudo`, can get at the files of any of them, so isolation either took `sudo` away or did not hold. If you had it on, agents have `sudo` and `/tmp` again, and can read the files of the other workspaces. To keep something from them, run a second Wirebot: see [Several Wirebots](README.md#several-wirebots).

### Fixed

- The web app opens the settings, skills, schedules and usage of a workspace that has no bot yet, or whose bots do not work. MCP servers can be added there before the first bot.

## [0.7.0-beta1] - 2026-12-31

### Added

- **Workspaces**: keep a job, a project and your personal life apart in one Wirebot. Each workspace has its own bots, files, home folder, accounts, providers' sign-ins, skills, MCP servers, schedules and settings; you switch by writing to another bot. What you have now is the main workspace and stays where it is. See [Workspaces](https://github.com/sadfun/wirebot/blob/v0.7.0-beta1/README.md#workspaces).
- `/workspace Work` makes one from Telegram, with a new bot that Telegram makes in a few taps and Wirebot connects by itself. `/workspace` lists them.
- The web app shows any of the workspaces, and **Settings → Workspaces** makes, changes and deletes them, connects their Telegram, Slack and Discord bots, and gives them skills of the main workspace and MCP servers of the others.
- **Docker**: **Isolate workspaces** there, or `WIREBOT_ISOLATION=on`, has the kernel keep the agents of each workspace to its own files. They then have no `sudo` and a folder for temporary files of their own. It needs Linux 6.2 on the host, and is off unless you turn it on.

### Changed

- What Wirebot keeps is in one SQLite database, `/data/wirebot.db`, in place of JSON files and transcripts. What you have moves there at the first start. The old files stay as they are and are not read again, so an older Wirebot would go on from where they end; delete them once you will not go back.
- Agents find a chat to write to with a new tool, `chats`; there is no `/data/chats.json` any more.
- With several bots, each connects by itself. One whose messenger is down used to hold up those after it, all schedules and what a restart had cut short, and one that was refused ended Wirebot; now the others work, and **Settings → Workspaces** says what is wrong with that one. Wirebot still ends when all are refused.
- The web app opens for a person once the bot they come by has connected. A Telegram token that was revoked opens it no more, even while it is still in the configuration.

### Fixed

- After a restart, work goes on that used to be lost:
  - a turn whose messenger could not be reached at a few starts, or could not say who its person is;
  - a message sent while the answer before it was still on its way;
  - a schedule's run that was due just as Wirebot stopped. A one-off used to be paused without having run.
- A handed-over task that ended just as Wirebot stopped is told of as done, not as failed.
- A task you stopped is not set going again after a restart by the end of one it had handed on.
- **Slack**: a schedule is no longer paused when Slack does not answer who its owner is. It waits and asks again. After a restart, work of someone who may no longer use Wirebot does not go on because Slack was slow to say so.
- **Slack** and **Discord**: a Wirebot that starts before its network does waits for it, as it does with Telegram, and no longer ends.
- **Slack**: a schedule whose owner Slack cannot name yet no longer keeps those of other messengers waiting.
- A change that could not be written, as on a full disk, is not made: it used to count until the next restart.
- A crash no longer leaves what Wirebot keeps half changed, such as an answer that is written down while its turn still counts as cut short.
- When the quick tunnel's address changes while Wirebot starts, the bots' buttons get the new one.
- Stopping Wirebot waits for a provider that is still ending, and no longer for an open page of the web app.
- `curl` and `cloudflared`, as Wirebot runs them, no longer read settings from the agents' home folder.

## [0.6.1] - 2026-12-29

### Changed

- Wirebot takes a third less memory at rest: 130 MB with both providers open instead of 199 MB, their own programs, `codex` and `claude`, not counted. It is built with Bun 1.5, whose new `bun compile` turns it into machine code ahead of time; Bun still calls that way of building experimental.
- The adapters Wirebot speaks to Codex and Claude through are two programs beside it, `codex-acp` and `claude-agent-acp`, and the image no longer holds a folder of their packages. Each has its own copy of what Bun runs programs with, so the image is 0.1 GB larger.

### Fixed

- **Slack**: a large table no longer falls apart into a dozen messages of plain text. Slack takes at most 10,000 characters of one table, and Wirebot cut a long answer at 11,000; it now cuts at 10,000, and a longer table goes on in the next message under the same head.
- **Slack**: the web app names commands as Slack takes them, `/wirebot login codex` and not `/login codex`.
- `/help` lists the commands of Codex without its skills, which filled several messages and do not work as commands. To use one, name it in a message as Codex does: `$skill`.
- The Slack guide names the buttons Slack's app page has today.

### If you build Wirebot yourself

- It needs Bun 1.5, and an image is built on the architecture it is for: `bun compile` does not build for another one.
- `WIREBOT_AGENTS_DIR` and `WIREBOT_TOOLCHAINS_DIR` are gone. The adapters are ordinary dependencies, and `bun run agents:update` moves them to their latest versions. `CODEX_PATH` and `CLAUDE_CODE_EXECUTABLE` name the providers' own programs, if you want others than the ones that come with the adapters.

## [0.6.0] - 2026-12-28

Claude joins Codex, every chat can move between the two, and the agents get the messengers' own APIs. This section says what changed since 0.5.1; the sections of the betas below have every detail.

What to do yourself after this update:

- **There is no way back to 0.5.1** on the same volume: it does not start on what 0.6.0 writes. Chats, schedules, files and Codex's sign-in are carried over. If you want a way back, copy the volume before you update; a quick install updates by itself, unless you turn `wirebot-updater` off first.
- **Slack**: put the manifest from [docs/slack.md](docs/slack.md) into your app and reinstall the app. Its new permissions and events let the bot answer the message that invites it to a channel, react, and use Slack's API for the agents. Inside a thread, commands are `@Wirebot /new`. If you renamed the command `/wirebot`, name it so again.
- **Discord**: open the bot's invite link again with the **Attach Files** and **Add Reactions** permissions ([docs/discord.md](docs/discord.md)), or its files cannot reach you. Each command is now one of its own: `/new`, not `/wirebot new`.
- **`CODEX_CHATGPT_TOKEN`** is no longer read: sign Codex in with `/login codex`.
- **Paths**: the first start moves what is in `/data/workspace` to `/data/workspace/default`. Full paths written down before, as in a script or a schedule's prompt, need `/default` added. Nothing moves if you set `CODEX_WORKSPACE` yourself.
- **Enter the container** with `docker compose exec wirebot as-agent bash`.

### Added

- **Claude**, on your Claude plan or an API key, with Opus 5.6 and Sonnet 5.6. Both providers run in their own harnesses, through their [Agent Client Protocol](https://agentclientprotocol.com) adapters.
- `/model` moves a chat to another provider or model, and the next one gets what was said, up to 300,000 bytes; in a longer chat the oldest is left out.
- Agents hand tasks to each other, on any model, and follow them: how far a task is, a list of tasks, a word to one that works or has ended.
- `/readonly` keeps the agents of a chat from changing files, for Codex and Claude alike (Docker).
- Agents use the bot's own API in Telegram, Slack and Discord: they write to other chats, read around a message, send files and react. Every event of the bot is copied to `/data/events`, about 100 MB per messenger, for scripts to follow.
- Files both ways in Discord. In every messenger, a reply and its files come together.
- Agents' questions reach you as buttons and wait as long as you need; a reply being written has a **Stop** button in Slack and in private Telegram chats.
- Schedules run once, monthly, yearly or a number of times. Long-running scripts are services in `/data/services`.
- The skills, instructions and MCP servers you set up once are there for both providers.

### Changed

- **Docker**: the agents can no longer read the messengers' tokens or change Wirebot itself, and keep `sudo` for the rest. It needs Linux 5.19 and Docker 23, or newer; without them Wirebot works as before and says so in its log.
- What a restart, an update or a crash cuts short goes on by itself.
- `/stop` ends all that runs in the chat, commands left in the background included.
- In a Telegram group the bot answers when it is called: by a tag, a reply to it, or a command.
- A scheduled run's last message is posted in its chat, unless it has nothing to tell. Schedules are one list for everyone who may use the bot: anyone allowed may change or delete any of them.
- The web app is redrawn, with the limits of each provider in a tab of their own.

### Removed

- `/back` (choose with `/model`), `/reload`, and the settings pages for Codex's model, providers, access, features and environment. What you set there still applies, and is changed in `/data/codex-home/config.toml`.

## [0.6.0-beta22] - 2026-12-28

### Added

- **Docker: read-only chats, the same for Codex and Claude.** `/readonly` keeps the agents of a chat from changing files, with `sudo` too, while they still read, run commands and search the web; sent again, it ends that. They can write only in `/tmp`, `/var/tmp` and the provider's own folder, so a build or a test that writes into the project fails. The network, databases and the messengers stay open to them. The read-only session is another one, told what was said in the chat; while it is open, the provider runs a second process. An agent can hand over a read-only task too (`read_only`), and what a read-only agent hands over always is one.
- `task_status` says what a working task does: how many steps it has taken and the ten latest, each cut to 1,000 characters, with the time of each. Without a task's id it lists the chat's tasks: all that work, and the ten that ended last.
- An agent can attach files from `/tmp` too, not only from the workspace.

### Changed

- **Docker**: the settings no longer offer Codex's modes other than full access. Docker keeps their sandbox from starting, so Codex asked before every command in them.

### Fixed

- A task that is written to after it ended shows the time it started again, not the time of its first start.

## [0.6.0-beta21] - 2026-12-28

### Changed

- In full access Claude no longer asks you about an `rm` that Claude Code's own check stops, such as one of the folder its shell stands in or of the whole workspace: Wirebot refuses it at once.

### Fixed

- When an agent asks before it runs a command, the question shows the command as code, whole and with its lines as they are, and the reason under it. The chat read the command as Markdown: its lines ran together, and parts of it turned bold or into links.

## [0.6.0-beta20] - 2026-12-28

What to do yourself after this update:

- **Enter the container** with `docker compose exec wirebot as-agent bash`; `fence` is gone.
- **Quick install**: run the installer once more. It keeps your settings and writes a new updater. The old one cannot ask this version whether it is working, and would update in the middle of a task.

### Changed

- **Docker**: what keeps the agents from the messengers' tokens and from Wirebot itself is much simpler: three short scripts in place of a program of our own that stood between the agents and everything they ran. The agents are the same ordinary user with `sudo`, and what they cannot reach is the same. For the agents:
  - `sudo` no longer works in the shell of another user, over SSH into the container, or in a `cron` job.
  - `crontab` no longer needs `sudo`, and files of root can be read and changed without it.
  - An agent can end Wirebot's process, as with `pkill -f wirebot`; the container then starts again, and the work goes on.

### Fixed

- **Docker**: programs under `sudo` in a terminal that a person opened in the container can use that terminal (`/dev/tty`), as to ask for a password.
- **Docker**: scripts an agent runs with `sudo` see who ran them: `SUDO_USER`, `SUDO_UID` and `SUDO_GID` named root, so what such a script gives back to its user stayed root's.
- **Docker**: a command run through `sudo` with its input or output closed (`<&-`) returns its own exit code, not 137.

## [0.6.0-beta19] - 2026-12-27

### Changed

- `/stop` ends everything that runs in the chat, the commands an agent left in the background included, and your next message goes on in the same session. `/new` is no longer needed to end those. A program that should outlive `/stop` is a service in `/data/services`, which it does not touch.

### Fixed

- With Codex, `/stop` left a running command at work: Codex counts any command that takes long as background work, and a cancelled turn does not end that.

## [0.6.0-beta18] - 2026-12-27

What to do yourself after this update:

- **Enter the container** with `docker compose exec wirebot fence run bash`, not with a plain `bash`: that one is outside the fence described below, and has the tokens in its environment.
- **Quick install**: run the installer once more. It keeps your settings and writes a new updater, which asks Wirebot for its state from behind the fence.
- **Your own scripts**: what was in `/opt/wirebot` in the image is in `/wirebot`.

### Added

- **Docker**: an agent, who has root in the container, can no longer read the messengers' tokens or change Wirebot itself, which is now in `/wirebot`. The rest of the machine is the agents' to change, as before, and `sudo` works as before. The kernel's Landlock does it, in the same container: it needs Linux 5.19 and Docker 23, or newer; without them (Ubuntu 22.04's original kernel, Docker Desktop) Wirebot works as before and says so in its log. Two small things differ for the agents: a new folder cannot be made directly in `/` (`/app`, `/code`, `/nix`, `/src` and `/workspace` are there), and `crontab` needs `sudo` in front.
- The agents are told to build what Wirebot does not do on what it gives them, such as schedules, services, the messengers' APIs and skills, and not on a change of Wirebot.

### Changed

- **Docker**: Wirebot runs on libraries of its own and trusts only the certificate authorities built into it, so nothing an agent changes in the system reaches it. If your network needs an authority of your own, mount its file read-only and name it in `NODE_EXTRA_CA_CERTS`.

## [0.6.0-beta17] - 2026-12-27

### Changed

- In a Telegram group the bot answers when it is called, as in Slack: by a tag, a reply to one of its messages, or a command; the answer to its own question needs none of them. With privacy mode off, or as the group's admin, it used to answer every message of the people allowed.

## [0.6.0-beta16] - 2026-12-27

What to do yourself after this update:

- **Slack**: put the manifest from [docs/slack.md](docs/slack.md) into your app and reinstall the app. Its new permissions let the agents use Slack's own API as the bot (`reactions:read`), and its new events (`reaction_added`, `reaction_removed`) reach the agents' scripts. Wirebot now answers only its own command, `/wirebot`: the app's other slash commands are left to scripts, in the copy of events. If you renamed it, name it `/wirebot` again.
- **Schedules**: a run's last message is now posted in the schedule's chat, so a prompt that says to post there with `send_message` should just say what to tell. One that writes to another chat names it by Wirebot's own id, from `chats`: put that chat's ids in the messenger in its place, say that the run writes there through the messenger's API, and, if the schedule's own chat should hear nothing, say so. `telegram:-100123:7` is `chat_id` -100123 with `message_thread_id` 7 (`:0` is the chat itself, `:direct:5` is `direct_messages_topic_id` 5); `slack:C123:1700000000.000100` is `channel` C123 with `thread_ts` 1700000000.000100 (`slack:C123`, as `chats` named a channel, and `slack:D123:main`, a direct chat, are the channel itself); `discord:<id>` is the `channel_id`, a thread's too. Ask an agent to change the prompt, or change it in the web app's **Schedules** tab: `/schedules` only lists them.

### Added

- Agents use each messenger's own Bot API, which they know well, with the bot's rights: they read a thread or a channel when more of the conversation would help, write to other chats and people, send files and react. Wirebot gives them a local address per messenger that puts the bot's token in (`WIREBOT_TELEGRAM_API`, `WIREBOT_SLACK_API`, `WIREBOT_DISCORD_API`, on ports 8788–8790 of `127.0.0.1`; `WIREBOT_API_PORT` moves them); their environment still holds none of the real tokens. The bundled `wirebot-messengers` skill says how.
- Each message reaches the agent with its ids in the messenger's API: the chat's, the thread's, the message's and its author's. A session's system prompt names the chat it began in by the same ids, so a scheduled run knows its chat.
- Every event the bot receives is copied, as it comes, to `/data/events/<messenger>.jsonl`, one JSON line each, marked when Wirebot took it as its own. Any number of scripts can follow it at once without taking anything from Wirebot, which alone holds the bot's stream: “watch #alerts and DM me when someone mentions me” works. A file is renamed `.1` at 50 MB, so about 100 MB are kept per messenger.
- **Docker**: long-running scripts are services of runit: a directory `/data/services/<name>/` with an executable `run`, in any language, runs while Wirebot does, again after a restart or an update, and again when it exits.

### Changed

- A scheduled run's last message is posted in its chat, with **Continue this run**. A run with nothing to tell says `NO_REPLY`, and nothing is posted. It used to have to send its message itself.
- In a group, a channel or a thread the agent gets only the messages addressed to the bot (in Telegram, those of the people allowed), and reads what was said around them itself when that helps. Wirebot used to add the latest messages (50 of a Slack thread, 20 of a channel; 100 of a Discord thread, 30 of a channel; in Telegram what the bot overheard).
- `start_in_chat` takes the chat's id as the messenger's API gives it.
- A task's whole record, and what a handover left out, are files the agent reads itself, named to it.
- Wirebot keeps running when another program reads the bot's Telegram updates or sets a webhook, or when Slack limits its connections: it says so in its log and listens again. It used to stop.
- What a restart, an update or a crash of Wirebot cuts short goes on by itself, in the session it was in: a chat's turn, a scheduled run, a handed-over task. Only handed-over tasks used to. `/stop` keeps anything from going on, also when Wirebot restarts right after it, and work that three restarts in a row have cut short is left until someone writes again.
- A reply that Wirebot's stop cuts short says so, and no longer that the provider failed.
- Telegram buttons that Wirebot did not post are left to whoever posted them: Wirebot no longer answers their presses or takes them off.

### Fixed

- When Wirebot stops while a scheduled run goes on with what a task it handed over found, the run goes on after the restart, and its answer comes. It used to be lost.
- After a restart, work goes on only for someone who may still use Wirebot.

### Removed

- Wirebot's own tools for chats: `chats`, `send_message`, `react_to_last_message`, `conversation_history` and `conversation_search`. The messengers' APIs do it; on Telegram, whose API keeps no history, the copy of events does, from this version on and without the bot's own messages. Wirebot still marks with 👀 a message taken into work under way.

## [0.6.0-beta15] - 2026-12-27

### Changed

- A chat you move to another provider comes with its whole history, up to 300,000 bytes, some 100,000 tokens. It was cut at 64,000 bytes. In a longer chat the oldest of what was done is left out first, and messages last.
- What a handed-over task found always comes back whole. Past 16,000 bytes the agent had to look it up.
- **Docker**: an update from 0.5 moves what is in `/data/workspace` to `/data/workspace/default` and leaves no links behind. Full paths written down before, as in a script or a schedule's prompt, need `/default` added. A folder of the host's mounted inside `/data/workspace` stays where it is.

### Removed

- What carried chats, schedules and files over from the earlier 0.6.0 betas. What 0.5 kept is carried over as before.

## [0.6.0-beta14] - 2026-12-25

What to do yourself after this update:

- **Slack**: put the manifest from [docs/slack.md](docs/slack.md) into your app and reinstall the app. Its new permission (`app_mentions:read`) and event (`app_mention`) let the bot answer the message that invites it to a channel. An app made through the quick install also gets the permissions it lacked: `reactions:write` for the bot's emoji reactions, `channels:read` and `groups:read` for the names of channels. Everything else works without them.
- **Discord**: give the bot the **Attach Files** permission, or its files cannot reach you: open its invite link again with that permission added.
- **Docker**: nothing, as a rule. All chats now work in `/data/workspace/default`: the first start moves what is in `/data/workspace` there and leaves links at the old places. A folder of the host's mounted inside `/data/workspace` stays where it is, with a link to it in `default`. If you set `WIREBOT_WORKSPACE` yourself, nothing moves. MCP servers added with `claude mcp add` were kept for the old folder alone: add them again, best in the web app, where every provider gets them.

### Added

- A chat belongs to no provider. When you move it with `/model`, the next provider gets what was said in the chat and it has not seen, with your next message: nobody has to look anything up or be told again. Coming back to a provider goes on with the session the chat had there, and with what was said meanwhile.
- Files are part of a reply in Telegram, Slack and Discord alike: the agent attaches them, and they arrive with the text in one message wherever the messenger can show them so. A path or a link in a reply no longer sends anything by accident.
- When a file could not be attached, or the messenger refused it, you are told why, and so is the agent.
- Discord takes files both ways: photos, documents and voice messages reach the agent, and its files reach you.
- In groups, channels and threads the agent knows who wrote each message, and gets what was said there since it last answered. Slack gives it a thread's first message and latest 50, or a channel's latest 20 of the past day; Discord a thread's last 100, or a channel's last 30 of the past day. In a Telegram group the bot sees what people say to each other only with privacy mode off, or as an admin there.
- `/new` takes words and files: `/new fix the login bug` starts afresh with them as the first message.
- An agent can write to a task it handed over, while it works or after: the task goes on with all it knows. It can also choose how much the task may do on its own, never more than itself.
- A reply being written has a **Stop** button in Slack and in a private Telegram chat. It does what `/stop` does.
- In Telegram a picture stands where the reply's text shows it.
- Slack: forwarded messages, HTML files and files from channels shared with other workspaces reach the agent, and so do links to files kept in Google Drive and alike.
- Discord: you can mention the bot without a word, after a discussion or in reply to a message.
- A schedule can run just once: ask for “in two hours”, or pick **Once** in the web app. It leaves the list after it has run. If it failed, it stays, paused, with the reason, and runs again when you give it a new time.
- Schedules can be monthly and yearly, stop after a number of runs, and name a day such as “the last Friday of the month”. The web app says what is wrong in a custom rule while you type it.

### Changed

- An agent's question waits for as long as you need; it used to give up after 5 minutes. Answer with a button or simply write. Written under a permission request, your message refuses every request open in the chat and tells the agent what to do instead.
- `/stop`, `/new` and moving the chat to another provider withdraw a question the agent asked.
- `/stop` and `/new` also take back a message still on its way to the agent, such as one whose file is being downloaded. When only work in the background is left, it says so: `/new` ends that.
- `/new` closes the old session, with what it left running in the background.
- `/restart` ends the turns that only wait for a person's answer, and waits for the rest. An automatic update does not wait for them either.
- When someone else's question holds your message up in a group, the bot says so.
- Handed-over tasks are ordinary sessions, kept in the volume: a restart of Wirebot does not lose one, a long result is not cut at 20,000 characters, and `/stop` stops whatever a task handed on too. If you moved the chat to another provider meanwhile, that one gets the result.
- The shared instructions (`/data/shared/AGENTS.md`) go into every session's system prompt. Wirebot no longer links them into the agents' homes, so an agent's own `CLAUDE.md` or `AGENTS.md` does not switch them off, and a change reaches open chats with your next message.
- A new or changed MCP server reaches open chats at once, and a working one as soon as it is done. It used to need `/new`.
- Several photos or files sent together are one message to the agent.
- Schedules are one list for all chats and for everyone who may use this Wirebot: `/schedules`, the agents and the web app show every schedule with its chat, and anyone allowed may change, pause or delete it. Each person used to see only their own.
- Schedules are told in words everywhere: “Every weekday at 09:00 (Europe/Berlin)”.
- A schedule set to every two or more hours counts real hours, so the time of day it runs at moves by an hour when the clocks change.
- A reply in a Telegram group without topics is part of the group's one chat. Each thread of replies used to be a chat of its own.
- Telegram's questions show what each option means, let you pick several where that makes sense, and keep your answer under them. In a group the command menu lists only the commands that work there.
- Slack's commands are `/wirebot new` in a direct message and `@Wirebot /new` inside a thread. The bare word `new` is an ordinary message.
- Slack's answers keep their headings, lists and tables. Questions with several answers have checkboxes, and long lists have a menu.
- Discord lists each command in its own menu: `/new`, `/stop`, `/model` and the rest, instead of `/wirebot new`. `/agent` runs the provider's own commands, such as `compact`. Values are suggested as you type.

### Fixed

- Agents' questions (Claude's, and Codex's in its question form) reach you: they were lost, and the agent went on without an answer.
- After a restart of Wirebot, a chat's session keeps the model, effort and mode it had.
- The web app's quick tunnel is opened again when it falls, or when Cloudflare drops it after some time offline, and the bot's links follow its new address. When Cloudflare gave no tunnel, Wirebot could take `api.trycloudflare.com` for the web app's address.
- Renaming a schedule or changing its prompt no longer loses a run that is waiting.
- When a restart cuts short a schedule's only or last run, its chat is told. The run used to be dropped without a word.
- **Continue this run** works while the run is still going, and `/model` no longer waits for a scheduled run.
- A schedule whose rule has ended is shown as paused, with the reason.
- A scheduled run that could not start because the disk was full is told to its chat as failed.
- Telegram: a picture link in a reply no longer turns the whole message into plain text, a long reply keeps its live preview, a message Telegram makes wait is sent once the wait is over, and files keep a `;` or `%` in their names.
- Slack: `/wirebot new` starts afresh. It used to hand the old conversation to the new session.
- Slack: a large file is no longer cut off after 30 seconds, messages of one chat reach the agent in the order you wrote them, and pasted code keeps its indentation.
- A Discord reply quotes the message it answers again, once the work is done.

### Removed

- `/back`: choose the provider again with `/model`.

## [0.6.0-beta13] - 2026-12-25

### Changed

- A task one agent hands to another (`delegate_task`) works out of sight, and the agent you asked answers you with its result. It used to open a Telegram topic, or a Slack or Discord thread, of its own every time, which was too much for what is mostly a second opinion. Only the task's permission requests reach your chat, saying whose they are. Say that you want to watch the task or talk to its agent yourself, and it runs in a topic or thread as before: `delegate_task` takes `start_in_chat`, the chat to open it in.

## [0.6.0-beta12] - 2026-12-22

### Added

- Claude Opus 5.6 and Sonnet 5.6. Claude's "Opus" and "Sonnet" now mean these, in new chats too where one of them is chosen in Settings; Opus 5.5 and Sonnet 5.5 are choices of their own. A chat already begun on Opus 5.5 stays on it until you pick another with `/model`.

### Changed

- Claude runs on claude-agent-acp 0.119.0 (was 0.117.1) and Claude Code 2.1.355 (was 2.1.341).

### Fixed

- A reply's progress shows every note Claude writes between commands. Some stayed hidden behind an earlier one.

## [0.6.0-beta11] - 2026-12-21

### Fixed

- A voice message is no longer transcribed twice. When a message was nothing but a voice message, the agent got its transcript as the message's words, with the recording listed beside them and nothing to tie the two together. Claude took them for two messages and ran the recording through a speech-to-text tool of its own. The recording is now listed as already transcribed.

## [0.6.0-beta10] - 2026-12-21

### Fixed

- A reply's "Thinking…" shows as soon as your message arrives. In a new chat, or one quiet for 10 minutes, it waited until Claude's session had opened: two to three seconds with nothing on screen.

### Changed

- Claude's reasoning shows as it did before beta9: only its short notes between commands.

## [0.6.0-beta9] - 2026-12-21

### Fixed

- Claude's replies show its reasoning while it thinks, from its first seconds, as Codex's do. Claude Code asked only for Claude's short notes between tool calls, so a reply stood at "Thinking…" with nothing under it until the first command, up to a minute at high effort, and looked as if Claude had not started.

## [0.6.0-beta8] - 2026-12-15

### Fixed

- A reply to someone who mentions the bot in another chat (guest mode) shows its progress line by line, in a quote: Telegram's Markdown joined the lines into one paragraph, with the cursor as a block, and linked a command's file names such as `CHANGELOG.md`.
- Text Wirebot adds to such a reply after it is done, such as an error, now follows the reply instead of replacing it with the first progress.

## [0.6.0-beta7] - 2026-12-15

### Fixed

- Codex in the container starts in its Full access mode again, as `config.toml` says. Its adapter started every session in Auto review whatever the file said, and that mode runs each command in Codex's sandbox, which cannot start in the container, so every command went to Codex's reviewer first.
- A read-only task no longer goes to Codex in the container: Codex's read-only mode is its sandbox too, so it asked you before every command, even `sleep 5`. `delegate_task` now refuses `read_only` for Codex there, and the agent hands the task to Claude, whose read-only mode works anywhere, or to Codex without it. `agents` says which providers can take a read-only task.
- Where a task runs, its first message says when it is read-only.

## [0.6.0-beta6] - 2026-12-15

### Fixed

- **Usage** shows Claude's limits again. Claude's adapter reads them only through an open session, and Wirebot closes a chat's session once the chat is quiet, so the tab mostly had nothing to show. While the tab is open, Wirebot now holds one empty Claude session to read through, and ends it a few minutes after the tab closes.

## [0.6.0-beta5] - 2026-12-15

### Changed

- The web app and Telegram Mini App are redrawn: a palette of Wirebot's own in light and dark instead of Telegram's theme colors, icons beside each page, setting and schedule, cards to pick the provider new chats use, pickers that open as a sheet on a phone and as a menu on a desktop, chips for how often a schedule repeats, and a floating tab bar. Inside Telegram the app follows the client's light or dark mode and paints its header and background to match.
- **Usage** is a tab of its own, at `/app/usage`: each provider's limits as bars, with when each resets, checked every minute while the tab is open. The Settings page and the desktop rail no longer show them.
- Codex and Claude are **providers**: Wirebot is the agent, and works through them. The Mini App, the bot's messages and commands, and the README say so; **Settings → Agents** is **Settings → Providers**, at `/app/settings/providers`. `WIREBOT_AGENTS` keeps its name.
- **Settings → Providers** shows each provider with its own mark, its account beside a signed-in badge, and the command that signs in one that is not, with a copy button. The other pages show the marks too.

### Fixed

- A schedule's summary no longer lowercases a day: "Runs on Mon at 09:00".

## [0.6.0-beta4] - 2026-12-14

### Added

- An agent hands a task to another agent, or to itself on another model or effort, with `delegate_task`: a session of its own with every tool that agent has, in your settings for it or read-only. The task's last message comes back to the agent that handed it over, which answers in the chat. `agents` lists the agents with their models and options, as the agents report them; `task_status` and `task_cancel` follow and stop a task.
- A task runs in a chat of its own beside yours where the messenger has room: a new Telegram topic, a new Slack or Discord thread. You follow it there, answer its requests, and can go on with that agent afterwards.

### Removed

- `ask_model`, the read-only second opinion: `delegate_task` with `read_only` does the same, as a full session you can see. The agents' own subagents are untouched.

## [0.6.0-beta3] - 2026-12-14

### Changed

- **Settings → New chats** shows the agent new chats start with and its own options right under the choice of agent; the other agents' options fold away below. Picking Claude shows Claude's models at once.
- A setting shows the value that applies, from the agent's own choices, with no second "default" beside the agent's. Picking the agent's default value lets the setting follow the agent's default again. Slack's and Discord's settings pickers likewise.

### Fixed

- `bun test` again passes: a test still built the sign-in with its old arguments.

## [0.6.0-beta2] - 2026-12-14

### Changed

- A first start greets you and asks which agent you use, then signs it in; that agent becomes the one new chats use. Later, a message to an agent that is not signed in offers its sign-in or a switch to an agent that is.
- A message sent while a sign-in waits is no longer held in silence: Wirebot says where the sign-in waits, sends the message once it is done, and says so if it does not go through.

## [0.6.0-beta1] - 2026-12-14

### Added

- Claude, beside Codex. Wirebot now runs every agent through its official [Agent Client Protocol](https://agentclientprotocol.com) adapter (pinned in `agents/`), so each agent's own harness handles turns, tools, skills, approvals and sign-in. Adding another ACP agent is one entry in `src/agents/profiles.ts`.
- `/model` chooses the chat's agent and model from every agent's list. Another agent's model moves the chat to a new session there, which is told what came before.
- Every session can read and search the chat's history with any agent, and ask another agent for a second opinion (`ask_model`), which answers without changing anything.
- Skills and instructions in `/data/shared` and the MCP servers in Settings are shared by every agent, each loading them its own way.
- **Settings → New chats** chooses the agent new chats start with and each agent's starting options (model, effort, mode…), as the agents report them. **Settings → Agents** shows each agent's sign-in; usage shows each agent's limits.
- `/login` and `/logout` take an agent: `/login claude`. An admin's first message in a private chat signs in the chat's agent.
- `wirebot check` starts every agent and says whether it is signed in.
- `bun run e2e` runs Wirebot end to end with the real agents and your own subscriptions.
- Agents write to other chats: `chats` lists the direct chats, groups, channels and threads Wirebot is in, with who wrote there, and `send_message` posts to one as the bot, with workspace files the text links. The history tools read another chat by its id. Slack lists the bot's channels with `channels:read` and `groups:read`, now in the app manifest.
- A schedule can start later or run once: `start_at` sets its first run.
- Each chat message tells the agent when it came and the time zone schedules use, so “in two hours” works.

### Changed

- Any command Wirebot does not handle goes to the chat's agent as written, so `/compact`, `/review` and skill commands (`/review-branch`, `/prompts:draft`) are the agent's own; `/help` lists them. In Slack, `/wirebot <command>` runs any of them.
- `/stop` and `/new` also stop a scheduled run or a second opinion under way in the chat, so a message waiting behind it goes ahead.
- A scheduled run says what it has to with `send_message`, to its chat or to the chats its prompt names, and sends nothing when it has nothing to tell; Wirebot reports a failed run. The notification policy, the JSON a run ended with, and the stored notifications are gone; existing schedules carry over. A cron run no longer holds its chat up.
- A reply to a scheduled run's message no longer adds the run's stored result: the run's message is in the chat's transcript, which the agent reads.
- A Telegram guest-mode mention goes to the agent as written: Wirebot's commands act on the bot's own chats.
- `/new` starts a fresh session with the chat's agent and model. `/restart` restarts every agent once its running work finishes; messages sent meanwhile wait for it, and each chat then resumes its own session.
- A session is closed after ten quiet minutes, so it holds no agent process; the agent opens it again where it was on its next use.
- Files sent in Slack stay under `.wirebot/attachments` in the workspace, as Telegram's do, since the agent may open them after it has taken the message in.
- Voice transcription is Codex's own feature: it needs Codex signed in with ChatGPT, whichever agent the chat is on.
- `CODEX_WORKSPACE` is now `WIREBOT_WORKSPACE`; the old name still works.
- The installer no longer signs Codex in; the bot does, for every agent. `--anthropic-api-key` joins `--codex-api-key`.

### Fixed

- Telegram no longer shows "typing…" after a reply whose last draft update failed as it finished.

### Removed

- The Codex-specific settings pages (Model, Providers, Access & approvals, Features, Environment), `/reload`, and `CODEX_CHATGPT_TOKEN`. An agent's own configuration lives in its home (`/data/codex-home/config.toml`, `/data/claude-home/settings.json`), and API keys are the agents' own variables (`CODEX_API_KEY`, `ANTHROPIC_API_KEY`).

## [0.5.1] - 2026-12-11

### Changed

- Manage Codex providers in **Settings → Providers** in the Mini App and web app. Add or edit a gateway, Amazon Bedrock or Google Cloud configuration and confirm the shared default.
- Gateway keys stay on the host. The app accepts designated `WIREBOT_PROVIDER_` environment variable names.

### Removed

- Removed the `wirebot providers` and `wirebot threads` CLI commands introduced in 0.5.0. Existing providers and saved conversations are preserved.

## [0.5.0] - 2026-12-11

### Added

- Local operators can list, configure and select model providers, search saved threads, sample a reply, and move threads between sections. See the [CLI examples](https://github.com/sadfun/wirebot/blob/v0.5.0/README.md#local-codex-commands).
- Private admin `/status` requests show applicable ChatGPT security reminders. Settings show the default provider and individual spending limits in credits or USD.
- Human-only command approvals offer a one-time choice tied to the active turn. Scheduled runs and stale requests cannot grant them.
- CI runs a complete turn against the pinned app-server and a local Responses fixture, then searches and samples the saved thread.

### Changed

- Bundled Codex CLI 0.177.1, up from 0.166.0. Generated bindings and protocol checks now use the same experimental API that Wirebot negotiates at startup.
- Dynamic tools support structured results and errors when requested. Older callers still receive text.
- Thread resume skips unused history. Final delivery respects hidden and blocked answers, including their attachments.

## [0.4.0] - 2026-10-30

### Added

- A message sent while Codex is working on your own turn now joins that turn immediately, marked
  with 👀, instead of waiting behind it. Messages from other people in a group, replies to a
  scheduled run, and messages sent after `/stop` still queue.
- Failed turns suggest the command that can fix the problem, such as `/config` when a model is not
  found or `/compact` when the context window is full.
- The Usage card and desktop sidebar say when the account isn't allowed to use its included usage.
- `/status` and sign-in messages name the selected ChatGPT workspace.

### Changed

- Updated the bundled Codex CLI from 0.159.0 to 0.166.0 and regenerated the app-server protocol
  bindings. Replies include Codex's new partial answers ahead of the final answer instead of
  dropping them, and the account summary recognizes Google Cloud authentication.
- Slack and Discord post the final answer as a new message and then delete the progress message,
  instead of editing the answer into it. Messengers don't notify on edits, so the answer now
  notifies like any other message, and it lands below any follow-ups sent during the turn.
- The project now requires Bun 1.4.4 across local development, CI, release builds, and Docker.
- Slack Socket Mode runs on the unmodified `@slack/socket-mode` package. Bun 1.4.4's undici now
  supports WebSocket pings, so the `undici-real` alias and the package patch are gone.

## [0.3.6] - 2026-09-29

### Changed

- Updated the bundled Codex CLI from 0.157.0 to 0.159.0 and regenerated the app-server
  protocol bindings. Existing Wirebot integrations remain compatible; this update adds no
  new Wirebot features.

## [0.3.5] - 2026-09-25

### Changed

- Updated the bundled Codex CLI from 0.156.1 to 0.157.0 and regenerated the app-server
  protocol bindings. Existing Wirebot integrations remain compatible; this update adds no
  new Wirebot features.

## [0.3.4] - 2026-09-23

### Added

- Slack: `@Wirebot new` inside a thread and plain `new` in the bot DM restart the conversation's
  Codex task. The next message there carries the thread's messages from before the restart (the
  recent messages, in a DM) as plain-text context, so the fresh task knows the discussion without
  the previous task's memory. `/wirebot new` and `@Wirebot /new` gained the same carry-over.

### Changed

- Updated the bundled Codex CLI from 0.155.1 to 0.156.1 and regenerated the app-server
  protocol bindings. Codex retired the Friendly and Pragmatic personality choices, so the
  Model settings page no longer offers a style selector that Codex ignores. Existing Codex
  configuration files are left intact.

## [0.3.3] - 2026-09-21

### Changed

- Updated the bundled Codex CLI from 0.153.3 to 0.155.1 and regenerated the app-server
  protocol bindings. Existing Wirebot integrations remain compatible; this update adds no
  new Wirebot features.

## [0.3.2] - 2026-09-21

### Added

- `install.sh`, a POSIX `sh` install wizard for a fresh Linux server, runnable as a one-liner. It
  installs Docker when missing, signs Codex in with the device-code flow, connects Telegram, Slack,
  or Discord with every token verified against the messenger's API, optionally sets `PUBLIC_URL`
  after checking where the domain points (offering Caddy for automatic HTTPS, or as an origin behind
  Cloudflare's proxy), and starts Wirebot. `--yes` takes everything from flags or the environment
  for unattended installs.
- The installer registers `wirebot-updater.service`: it pulls newer images hourly and recreates
  the containers only after five idle `/healthz` checks in a row, one minute apart.
- `/healthz` reports `busy`, true while a turn, a scheduled run, or a queued message is in flight.

### Changed

- The web app and Telegram Mini App were redesigned around a summary and sub-pages. Settings
  opens as a summary list with usage limits, the current value of each configuration page, the
  remote session toggle, and the runtime controls; Model, Access & approvals, Features,
  Environment, and Remote session are separate pages that each save on their own. Wide browsers
  use a left rail that lists those pages with their current values and shows usage limits, and
  open Skills and Schedules as a list beside the detail; phones drop the tab bar on sub-pages in
  favor of a back link and one bottom action. Skill detail uses Instructions and Files tabs (a
  file tree beside the instructions on desktop), the Skills list is searchable, and schedules are
  rows with a pause switch whose delete action lives in the editor. Detail pages have
  bookmarkable URLs, and the app shows its version in the rail and on the Settings home.
- The browser bundle now ships React's production build.

## [0.3.1] - 2026-09-21

### Changed

- The web app now uses the Wirebot website's logo, favicon, and matching light and dark themes.

### Fixed

- An app-server that exits on its own — an OOM kill, a stray `kill -9`, or a crash — is now
  relaunched automatically with a short back-off (about 50 seconds across five attempts) instead
  of staying down until someone sends `/restart`. Turns wait during the relaunch and resume on the
  new server; `/restart` remains the fallback once the attempts are exhausted.

## [0.3.0] - 2026-09-05

### Added

- A standalone browser app for Settings, Skills, and Schedules, with bookmarkable routes,
  responsive desktop and mobile navigation, and system light/dark themes. Admins sign in using
  a private, one-use link from Telegram's `/web` or Slack/Discord's `/wirebot web` and
  `/wirebot config`; browser sessions preserve the originating messenger's schedule ownership
  and delivery destination. Telegram's existing Mini App authentication remains supported.
- Codex-aware `/healthz` responses report authentication and degraded states from a background
  account check. The HTTP server runs with any connector, including Slack-only and Discord-only
  deployments, and the endpoint remains a liveness check with HTTP 200.
- Container images bundle pre-built skills under `/etc/codex/skills`, including `wirebot-runtime`
  for filesystem, persistence, and installation guidance previously repeated in turn context.

### Changed

- The pinned Codex CLI is now 0.153.3, with regenerated app-server protocol bindings and progress
  labels for the newly supported agent collaboration tools.
- The project now requires Bun 1.4.0 across local development, CI, release builds, and Docker,
  including Bun's v2 text lockfile format.
- Bun's native Markdown and archive APIs now replace the `marked` dependency and the external
  `tar` process previously used to install Codex packages.
- Wirebot is now distributed under the MIT License.
- Codex itself is now the config validator: the Mini App previews check structure only, and
  semantic errors surface from the version-checked `config/batchWrite` at save time. The
  hand-maintained mirror of Codex's config rules is gone, and the feature list comes entirely
  from the app-server instead of a curated catalog.
- Voice transcription is best-effort: any transcription failure now forwards the voice message
  untranscribed with a notice instead of failing the turn.
- Instance-admin command gating moved into the bridge, driven by a connector-computed
  `isAdmin` flag, replacing per-connector enforcement.
- Telegram now shares the connector-common pending-choice and draft-throttle machinery, and
  all three connectors use one `tx:` command-button codec (Discord button payloads changed
  format) and one shared config-UI screen model.
- The settings Mini App client is split into focused modules with self-contained sections;
  the reasoning-effort slider became a segmented control, dropping the
  `@radix-ui/react-slider` and `class-variance-authority` dependencies.
- `codex check --apply` installs protocol bindings in place and relies on git to restore a
  failed upgrade; removals of app-server methods Wirebot never calls are informational
  instead of blocking.

### Fixed

- Slack and Discord replace the thinking placeholder with the completed answer, posting only
  overflow chunks as new messages. Failed edits fall back to posting the full answer, and turns
  without a final answer retain their latest progress.

### Removed

- The pre-0.0.27 automation-state migration, the Telegram menu-button read-back verification,
  the symlink-race-proof file open (workspace confinement and snapshotting remain), and
  assorted unused code and injection seams left over from the removed test suites.

## [0.2.1] - 2026-08-07

### Fixed

- Slack Socket Mode no longer reconnects every ~15 seconds in compiled builds. Bun substitutes
  its own undici shim for the undici package, which lacks the ping support that
  `@slack/socket-mode`'s connection health monitor relies on; socket-mode is now routed to the
  real undici implementation through an npm alias.

## [0.2.0] - 2026-08-07

### Added

- A text-only Discord connector built on discord.js, with direct messages, isolated server
  threads, streamed progress, native `/wirebot` commands, approvals, interactive Codex settings,
  scheduled notifications, strict user/admin allowlists, and safe mention suppression.
- A Slack connector over Socket Mode, including direct messages, mention-gated channel threads,
  approvals, file transfer, voice transcription, scheduled notifications, `/wirebot` commands,
  and an interactive Codex settings UI. Slack can run alongside Telegram or as the only connector.

## [0.1.0] - 2026-08-05

Initial Wirebot release, forked from [Telex](https://github.com/sadfun/telex) 0.0.28 and synced with Telex through 0.0.34. The bridge behavior — conversations, scheduled runs, voice transcription, media handling, the settings Mini App — carries over; the product, runtime, and deployment model are new.

### Added

- Headless Codex authentication from the environment: `CODEX_CHATGPT_TOKEN` signs in with a
  ChatGPT access token (workspace id derived from the token's claims, `CODEX_CHATGPT_ACCOUNT_ID`
  as an override; voice transcription included), and `CODEX_API_KEY` signs in with an OpenAI API
  key. Either is applied on every start; when unset, the interactive ChatGPT device-code `/login`
  flow is unchanged. Secrets are delivered over the app-server control channel and stripped from
  agent subprocess environments.
- `/compact` through Codex app-server's native compaction turn, with busy protection and visible
  progress for both manual and Codex-triggered automatic context compaction.
- An authenticated **Schedules** Mini App tab for viewing, creating, editing, pausing, resuming,
  and deleting owner-scoped schedules, with friendly cadence presets, custom RRULEs,
  revision-safe updates, and explicit delete confirmation.
- Telegram's native Mini App back button for nested Skills, Schedules, dialogs, and the
  full-screen editor, with in-page back controls retained outside Telegram.
- A mobile full-screen editor for every multiline Mini App input, with a local draft, character
  count, explicit Apply action, and discard confirmation.
- An authenticated owner can view, update, or delete an explicitly identified schedule from
  another conversation without changing its original delivery or thread binding.
- Unsaved Settings and Schedule drafts are protected when navigating between tabs, going back,
  closing the Telegram Mini App, or unloading the page.

### Changed

- The product is Wirebot: package metadata, `WIREBOT_*` environment variables, `.wirebot` state paths, user-facing strings, and protocol-facing identifiers (app-server `clientInfo`, thread `serviceName`, turn context keys, the dictation `originator`) all use the new name.
- Deployment is an Ubuntu-based container image published to GHCR for `linux/amd64` and `linux/arm64`. The image bundles a rich agent toolset (git, python3, build-essential, ffmpeg, imagemagick, and more), and updating means pulling a new image; a single `/data` volume preserves the workspace, the agent home directory, `/usr/local`, an optional Homebrew prefix, and all Codex state across updates. Codex is told this persistence contract on every turn.
- Inside the container the agent runs as an unprivileged user with passwordless sudo, Wirebot is PID 1 under tini, and Codex's default sandbox is `danger-full-access` — the container boundary is the sandbox. Source runs keep the `workspace-write` default.
- The runtime is Bun: releases are a single compiled executable built with bytecode compilation, minification, and embedded sourcemaps; the app version and Codex pin embed at build time; the Mini App client bundles with `Bun.build`.
- The pinned Codex CLI installs from the npm registry's platform tarball, verified against the registry integrity digest, and Wirebot spawns the native vendored binary directly — Node and npm are no longer needed anywhere. Pinned toolchains (Codex, cloudflared, curl-impersonate) are baked into the image. At runtime only the Codex CLI is downloaded on demand; cloudflared and curl-impersonate are invoked from PATH (the image bakes the pinned builds into a PATH directory), and when absent Wirebot degrades gracefully — no quick tunnel, and voice messages are forwarded untranscribed. Install markers record the platform target so a data volume cannot serve wrong-architecture binaries.
- The pinned voice transport is curl-impersonate 2.0.0 (curl 8.21.0).

### Fixed

- Extract the pinned voice transport without restoring archive ownership on Linux, so
  transcription installs under rootless containers and other restricted runtimes.

### Removed

- The in-place self-update subsystem: the release installer script, versioned release directories, the `current` symlink, rollback, the `/update` command, the exit-75 restart contract, and the `TELEX_UPDATE_*` / `TELEX_INSTALL_DIR` configuration. Container images are immutable; updates are a `docker compose pull` away.
- The mock-heavy vitest unit suite. Wirebot's tests are being rebuilt from scratch as end-to-end
  runs against the actual container image.

Earlier history lives in the [Telex changelog](https://github.com/sadfun/telex/blob/main/CHANGELOG.md).
