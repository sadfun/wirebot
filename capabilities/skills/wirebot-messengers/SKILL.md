---
name: wirebot-messengers
description: Use a messenger Wirebot is connected to (Telegram, Slack, Discord) through its own Bot API - read a chat or thread for context, send a message or file anywhere the bot can, react, DM someone - and follow the bot's incoming events from a script, such as to watch a channel and tell the person when something happens there.
---

# Wirebot's messengers

Wirebot gives you each connected messenger's own Bot API, with the bot's rights, through a local address that adds the bot's token. Use the API as its documentation says; only the address and the token differ:

| Messenger | Address | Token |
| --- | --- | --- |
| Telegram | `$WIREBOT_TELEGRAM_API/bot$WIREBOT_TELEGRAM_TOKEN/<method>`; files at `$WIREBOT_TELEGRAM_API/file/bot$WIREBOT_TELEGRAM_TOKEN/<file_path>` | in the path, as Telegram's own |
| Slack | `${WIREBOT_SLACK_API}<method>` (Web API); a file's `url_private` with `https://files.slack.com` replaced by the address's origin | `Authorization: Bearer $WIREBOT_SLACK_TOKEN` |
| Discord | `$WIREBOT_DISCORD_API/v10/...` (REST) | `Authorization: Bot $WIREBOT_DISCORD_TOKEN` |

A variable that is not set is a messenger whose API you do not have now: Wirebot is not connected to it, or its port was taken when Wirebot started (Wirebot's log says which). Libraries take the address as their API root: grammY `apiRoot`, python-telegram-bot `base_url` (`$WIREBOT_TELEGRAM_API/bot`) and `base_file_url` (`$WIREBOT_TELEGRAM_API/file/bot`), aiogram `TelegramAPIServer.from_base`, `@slack/web-api` `slackApiUrl`, Bolt `SLACK_API_URL`, discord.js REST `api`.

## What not to do

- Never take the bot's stream of updates: no `getUpdates`, `setWebhook`, `logOut` or `close` on Telegram, no Socket Mode connection (`apps.connections.open`) on Slack, no Gateway session on Discord. Wirebot holds it: on Telegram and Slack, taking it makes Wirebot miss messages, and on Discord every session counts against the bot's 1,000 a day, past which Discord resets the token. Read the copy below instead.
- Never revoke or reset the token (Slack `auth.revoke` deactivates the bot), and never change the bot's own settings (Telegram `setMySettings`, `setMyCommands`; Discord `PATCH /applications/@me`; Discord global application commands, which Wirebot writes at every start: use guild commands).
- The button beside the message field in Telegram is the owner's way into Wirebot's settings: the address refuses `getChatMenuButton` and `setChatMenuButton`.
- Write only where the person asked you to.
- Give your own buttons ids that are not Wirebot's, whose presses it takes: not beginning with `tx:` (Telegram, Discord), `q:` (Telegram) or `wirebot` (Slack, Discord).

## Each message's ids

Your system prompt names the chat your session began in, if it began in one, by its ids, and every message people send you carries its own, in the API's own field names (`chat_id`, `message_thread_id`, `message_id`; `channel`, `thread_ts`, `ts`, `user`; `channel_id`, `message_id`, `author.id`); one of your own commands, such as `/compact`, and the answer to a question you asked come without them. With them you can read around the message, reply in its thread, react to it, or DM its author.

- Telegram: the Bot API has no history and no list of chats. What the bot received since Wirebot began keeping it is in the events file below (`$WIREBOT_EVENTS/telegram.jsonl`), and Wirebot's tool `chats` lists the chats it has talked in, with these ids. Reactions take only Telegram's standard emoji. In groups the bot sees only what its privacy mode lets it. Where Wirebot uses a local Bot API server, `getFile` may answer with an absolute `file_path` that holds the bot's real token: never repeat or log it.
- Slack: `conversations.replies` (a thread), `conversations.history` (a channel), `reactions.add`, `chat.postMessage` with a user id as `channel` for a DM. The bot reads only conversations it is in. A file goes up in three calls: `files.getUploadURLExternal`, the bytes POSTed to its `upload_url`, which is Slack's own and takes no token (send none), then `files.completeUploadExternal`; `@slack/web-api`'s `files.uploadV2` sends its token to `upload_url`, so make the three calls yourself.
- Discord: `GET /channels/{id}/messages`, `PUT /channels/{id}/messages/{message}/reactions/{emoji}/@me`, `POST /users/@me/channels` with `recipient_id` for a DM. Where the bot lacks Read Message History, `GET /channels/{id}/messages` answers an empty list, not an error. A message's mentions ping unless `allowed_mentions` says otherwise: send `"allowed_mentions": {"parse": []}` unless the person wants people pinged. Search (`GET /guilds/{id}/messages/search`) works in servers only. A thread the bot creates is one Wirebot answers in, as in any thread the bot owns.

## Following events from a script

Wirebot appends every event the bot receives to `$WIREBOT_EVENTS/<messenger>.jsonl` (`telegram`, `slack`, `discord`), one JSON object per line, as it comes:

```json
{"at": "2026-12-27T09:00:00.000Z", "to_wirebot": false, "event": { ...the messenger's own payload... }}
```

- `event` is Telegram's Update, Slack's Events API `event` (or an interactive payload such as `block_actions`, a slash command's, Wirebot's being `/wirebot`, or `app_rate_limited` when Slack leaves out events past the app's hourly limit), or Discord's Gateway dispatch `{"t": "MESSAGE_CREATE", "d": {...}}`, unchanged but for what the next line says.
- `to_wirebot: true` marks what Wirebot took as its own: a message it gave to an agent session or ran as a command, a press of its own button. A session already answers those: a script must not. Of its commands and presses, what answers them is left out: Slack's `response_url`, `response_urls` and `trigger_id`, the pressed `message` and the button's `url`, and a Discord interaction's `token`.
- The bot's own messages and its edits of them are not in it, nor what only the connection is made of (Discord's READY, RESUMED and the servers' state at the start). Each event is there once, unless Wirebot stopped before Telegram or Slack heard that it arrived: they may send it again when Wirebot starts.
- Reactions are in it, on Slack and Discord the bot's own too, with the bot as their user. On Telegram only people's, none in a channel, and in a group only where the bot is an administrator.
- A line is written once Wirebot has decided whether the event is its own: at once on Telegram and Discord; on Slack, a message once Wirebot has read it with its files, and a mention about 2 seconds after it came. So Slack's lines can come a little out of their order: go by the event's own time (`date`, `ts`, `timestamp`).
- Follow it with `tail -n0 -F <file>` (or the same in any language): any number of scripts can, at once, and none takes anything from Wirebot or from each other. A file over 50 MB is renamed to `<name>.jsonl.1`, replacing the older one, and a new one begins: `tail -F` follows on.
- To answer what a script finds, send through the API above, e.g. a DM to the person who asked.

## Keeping a script running

Where `$SVDIR` is set, as in Wirebot's container, a long-running script is a service of `runsvdir`, which Wirebot starts and which starts the services again after a restart or an image update, and restarts one that exits: a directory `$SVDIR/<name>/` with an executable `run` that `exec`s the program in the foreground, in any language. It gets the variables above. `sv status <name>`, `sv restart <name>`, `sv down <name>`, which lasts until Wirebot starts again: a file `$SVDIR/<name>/down` keeps it stopped across restarts too (remove it, and `sv up <name>`, to start it again), and `rm -r $SVDIR/<name>` after `sv down` removes it. Write its log with a `log/run` of `exec svlogd -tt ./main` (after `mkdir -p log/main`), or to a file of its own. Where `$SVDIR` is not set, use the computer's own service manager, such as a systemd user unit, and give it the variables.
