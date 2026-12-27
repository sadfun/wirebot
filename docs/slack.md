# Slack connector

Wirebot can bridge the agents into Slack alongside Telegram. The connector uses
[Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode), so it
needs no public URL, webhook endpoint, or reverse proxy — the bridge dials out
to Slack exactly like the Telegram long-polling connection.

What works in Slack:

- **Direct messages**: write to the bot, watch it work, get the answer. The
  direct chat is one conversation.
- **Channels and group DMs**: mention the bot (`@Wirebot fix the build`) and it
  answers in a thread. Each thread is a conversation of its own. Every message
  to the bot needs a mention, in a thread it already answers in too, so people
  can talk there undisturbed.
- **What people said in between**: with each message to it the bot reads what
  others wrote in the thread, with their names: the first message and the
  latest 50. When you call it with a new message of a channel, it reads the
  channel's latest 20, none older than a day.
- **Files, both ways**: what you attach reaches the agent, and what the agent
  makes comes in the same message as its answer.
- **Questions**: when the agent asks something, or needs your permission, the
  question arrives with buttons, a menu or checkboxes, and waits for as long as
  it takes. Only you can answer it. You can also just write your answer: your
  next message there is it, and in a thread it needs no mention.
- **Scheduled runs** write to the channel or thread they were created in, with a
  Continue button; a run with nothing to tell posts nothing. A run whose prompt
  names other chats or people writes to them through Slack's own API.
- **Tasks of other agents**: a task one agent hands to another
  (`delegate_task`) works out of sight, and only its questions and permission
  requests reach the conversation. When you ask to watch it, it runs in a new
  thread of a channel, under a message that names it; mention the bot there to
  go on with that agent. The bot DM has no threads of its own, so name a channel
  there.
- **Slack's own API**: an agent calls Slack's Web API with the bot's rights,
  through a local address that puts the bot token in: it reads a channel or a
  thread when more of the conversation would help, posts to other channels and
  people, sends files and reacts. What it can do there is what the scopes below
  give the bot. Every event the bot gets is also copied to a file that the
  agent's scripts can follow.

The full web app works without Telegram. In a bot DM, `/wirebot config` or
`/wirebot web` gives admins a one-use browser sign-in link (valid for 5 minutes).
`/wirebot login` is another thing: it signs a provider in.

## 1. Create the Slack app

1. Open <https://api.slack.com/apps> and click **Create New App**.
2. Choose **From a manifest**, pick your workspace, and paste the manifest
   below (YAML tab). Rename the app if you like — the name is what you will
   @mention.
3. Click **Create**.

```yaml
display_information:
  name: Wirebot
  description: Codex and Claude in your Slack
  background_color: "#1a1d21"
features:
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: Wirebot
    always_online: true
  slash_commands:
    - command: /wirebot
      description: New chat, stop, model, schedules, status
      usage_hint: "new | stop | model | schedules | status | help"
      should_escape: false
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - chat:write
      - reactions:read
      - reactions:write
      - im:history
      - channels:history
      - groups:history
      - mpim:history
      - files:read
      - files:write
      - users:read
      - channels:read
      - groups:read
      - commands
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.channels
      - message.groups
      - message.im
      - message.mpim
      - reaction_added
      - reaction_removed
  interactivity:
    is_enabled: true
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false
```

### Updating an app you made earlier

The manifest above may have changed since. Open your app on
<https://api.slack.com/apps>, paste the new one under **App Manifest**, save,
and press **Reinstall to Workspace** when Slack offers it: new permissions count
only after that. Both tokens stay as they are.

An app with an older manifest goes on working, less what the missing permission
gives:

- `app_mentions:read` with the `app_mention` event: the message with which you
  invite the bot to a channel. Without it that one message goes unanswered, and
  you mention the bot again.
- `reactions:write`: the bot's emoji reactions.
- `reactions:read` with the `reaction_added` and `reaction_removed` events:
  reactions in the copy of events that agents' scripts follow.
- `channels:read` and `groups:read`: the names of channels, and the list of
  those the bot is in.

## 2. Collect the two tokens

- **App-level token** (`xapp-…`): in the app's **Basic Information** page,
  scroll to **App-Level Tokens**, click **Generate Token and Scopes**, name it
  (for example `wirebot-socket`), add the `connections:write` scope, and
  generate. Copy the `xapp-…` value — this is `SLACK_APP_TOKEN`.
- **Bot token** (`xoxb-…`): open **Install App** (or **OAuth & Permissions**),
  click **Install to Workspace**, and approve. Copy the **Bot User OAuth
  Token** — this is `SLACK_BOT_TOKEN`.

## 3. Decide who is allowed

Wirebot answers only authorized users. Two modes:

- **Allowlist**: comma-separated member IDs. In Slack, open a profile →
  **⋯ (More)** → **Copy member ID**; it looks like `U0123ABCDEF`.
- **Whole workspace**: `SLACK_ALLOWED_USER_IDS=*` authorizes every regular
  member of the workspace the app is installed in. Bots, deactivated
  accounts, single/multi-channel guests, and Slack Connect participants from
  other workspaces are still rejected (membership is verified through
  `users.info` and cached for ten minutes, so deactivating someone in Slack
  locks them out without a restart).

Everyone shares one Wirebot: the same agents and accounts, the same workspace
directory on the host, and the same conversation state per channel/thread.
Open it to the whole workspace only if that is acceptable.

Optionally, `SLACK_ADMIN_USER_IDS` (comma-separated member IDs) restricts
instance-wide commands — `/wirebot config`, `login`, `logout`, and
`restart`, plus browser sign-in with `web` — to the listed users. Unset, every
authorized user may run them. `/wirebot config` opens the web app through a
private sign-in link. Set `PUBLIC_URL` to an HTTPS origin or use the automatic
quick tunnel. Without either, `/wirebot config` keeps the compact in-chat
settings picker. Browser sessions last 12 hours. The schedules are the same list
for everyone allowed; new ones speak in the private chat you asked for the link
in.

## 4. Configure Wirebot

Add the three variables to the `.env` used by the Docker deployment or source checkout:

```dotenv
SLACK_BOT_TOKEN=xoxb-…
SLACK_APP_TOKEN=xapp-…
SLACK_ALLOWED_USER_IDS=U0123ABCDEF,U0456GHIJKL
```

All three must be set together; leaving them all unset keeps the connector
disabled. Telegram is optional when Slack is configured — with only the Slack
variables set, Wirebot runs Slack-only with the same web app. Restart Wirebot and check the log for
`Slack bot connected through Socket Mode`.

## 5. Talk to it

- **Direct message**: open the app under **Apps** in the Slack sidebar and
  send a message. If Slack says the app cannot receive messages, enable the
  Messages Tab: app settings → **App Home** → check *Allow users to send Slash
  commands and messages from the messages tab* (the manifest above enables it,
  but workspaces occasionally need a re-toggle), then reload Slack.
- **Channel**: invite the bot (`/invite @Wirebot`), then mention it:
  `@Wirebot what does this repo do?`. The answer opens a thread; go on there
  with a mention each time (`@Wirebot and now check the tests`).
- **Sign-in**: if no provider is signed in yet, your first message in the bot DM
  asks which provider you use and starts its sign-in; later, a message to a
  provider that is not signed in offers its sign-in or a switch to one that is.
  `/wirebot login claude` or `/wirebot login codex` signs one in any time.

### Commands

Slack takes every message that starts with `/` for a slash command, and lets no
app's slash command run inside a thread. So there are two ways to give one:

| Where                           | Write                                       |
|---------------------------------|---------------------------------------------|
| In a direct message with the bot | `/wirebot new`, `/wirebot model`, …         |
| Inside a thread                  | `@Wirebot /new`, `@Wirebot /model`, …       |
| Anywhere in a channel            | `/wirebot status`, `/wirebot help`          |

- `new` closes the session with all it runs and starts a fresh one; words after
  it (`/wirebot new fix the login bug`) are its first message. `stop` stops the
  work, `model` chooses the provider and model, `schedules` lists the scheduled
  runs, `status` shows the providers and their sign-in, and `help` lists
  everything. `login`, `logout`, `config`, `web` and `restart` work in a direct
  message only.
- Any other command goes to the chat's provider as written: `/wirebot compact`,
  or `@Wirebot /review` in a thread.
- A command always has its `/`. A plain "new" or "stop" is a message like any
  other.
- In a channel only you see what `/wirebot` answers. Each thread there is a chat
  of its own, so `/wirebot new`, `stop`, `model` and `schedules` typed in a
  channel only tell you where to write them.
- While the bot works, its message has a **Stop** button, which anyone allowed
  to use the bot may press.

## Notes and limits

- **Authorization**: messages, commands, and button clicks from users outside
  `SLACK_ALLOWED_USER_IDS` are ignored (and logged). What they say in a thread
  is part of what the bot reads there. Scheduled runs re-check the owner
  against the allowlist before every unattended execution.
- **Reading a thread**: the bot is given the words of other people and of other
  bots, their alerts included, with a word for each file or picture: ask for a
  file by attaching it to a message to the bot. When Slack does not let it read
  the thread, your message still goes, and the agent is told that it lacks the
  rest.
- **Files you send**: up to 100 MB each, of any type, forwarded ones and those
  from a channel shared with another workspace included. Of a file kept in
  Google Drive, Dropbox or alike the agent gets the link. Files are downloaded
  from Slack's own hosts only, where alone the bot token is sent. Voice clips
  are transcribed as Telegram voice messages are.
- **Files the agent makes**: a report, an archive, an image or another file from
  the workspace comes attached to the answer, ten to a message. A link or a path
  in the text sends nothing. A file that cannot be attached is named with the
  reason, and holds up neither the text nor the other files.
- **Questions**: what you write under a permission request refuses it, with any
  other open in the conversation, and tells the agent what to do instead. A
  request of a task that works out of sight takes its buttons only. Once a
  question is answered, skipped or withdrawn, its buttons go and a line says
  what became of it. After a restart of Wirebot an open question cannot be
  answered with its buttons any more; send your answer as a message instead, in
  a channel or thread with a mention of the bot.
- **Formatting**: answers keep their headings, lists, tables and code blocks.
  An answer Slack will not draw so comes as plainer text.
- **Rate limits**: a working bot edits its message at most every 3 seconds, as
  Slack asks.
