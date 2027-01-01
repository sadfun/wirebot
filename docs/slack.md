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
- **What people said in between**: when it would help, the agent reads the
  thread or the channel through Slack's API, so you can discuss something
  first and then ask the bot what it thinks.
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
`/wirebot web` gives the bot's owner a one-use browser sign-in link (valid for 5
minutes), in an answer only they see. `/wirebot login` is another thing: it signs
a provider in.

## 1. Create the Slack app

1. Open <https://api.slack.com/apps> and click **Create New App**.
2. Choose **Paste a manifest**, click **Continue**, and paste the manifest
   below (YAML tab). Rename the app if you like — the name is what you will
   @mention — but keep its command `/wirebot`: Wirebot answers only that one.
3. Pick your workspace, click **Next**, and then **Create**.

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
      - channel_id_changed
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
  those the bot is in. Without them you can let in people and the workspace, but
  find no channel.
- The `channel_id_changed` event: Slack gives a private channel another ID when
  you share it with another workspace. With the event, those you let in there
  stay let in; without it, let the channel in again.

## 2. Collect the two tokens

- **App-level token** (`xapp-…`): in the app's **Basic Information** page,
  scroll to **App-Level Tokens**, click **Generate Token and Scopes**, name it
  (for example `wirebot-socket`), add the `connections:write` scope, and
  generate. Copy the `xapp-…` value — this is `SLACK_APP_TOKEN`.
- **Bot token** (`xoxb-…`): open **Install App** (or **OAuth & Permissions**),
  click **Install to Workspace**, and approve. Copy the **Bot User OAuth
  Token** — this is `SLACK_BOT_TOKEN`.

## 3. Name the owner

The bot answers one person, its owner, until the owner lets others in. Slack
knows you by your member ID: open your own profile → **⋯ (More)** → **Copy
member ID**. It looks like `U0123ABCDEF`.

Add the three variables to the `.env` used by the Docker deployment or source
checkout:

```dotenv
SLACK_BOT_TOKEN=xoxb-…
SLACK_APP_TOKEN=xapp-…
SLACK_OWNER_ID=U0123ABCDEF
```

Until 0.7.0 is released, the image `latest` is 0.6.1, which needs the same ID in
`SLACK_ALLOWED_USER_IDS` too.

All three must be set together; leaving them all unset keeps the connector
disabled. Telegram is optional when Slack is configured — with only the Slack
variables set, Wirebot runs Slack-only with the same web app. Restart Wirebot and check the log for
`Slack bot connected through Socket Mode`.

Only the owner can open Wirebot's settings, sign the providers in and out, and
restart them.

### Let others in

Once Wirebot runs, send `/wirebot web` in a direct message to the bot, open the
link and go to **Settings → Access**. Begin to type a name there, and it
suggests whom you may mean:

- **A person** may write to the bot wherever it is, in a direct message too.
  Someone of another workspace you find by their member ID, or by their name
  once they have written to the bot.
- **A channel**: everyone of your workspace who writes in it, guests too. The
  bot has to be in it: `/invite @Wirebot`. It lets nobody write to the bot in a
  direct message, and nobody in from other workspaces of a channel shared by
  Slack Connect.
- **The workspace**: every full member, in all channels and in direct messages.
  Guests are not let in by it.

A channel and the workspace let in no bots and no deactivated accounts. Wirebot
asks Slack about a person again after ten minutes, so deactivating them there
locks them out without a restart.

Everyone let in works with the same Wirebot as you: the same agents and
accounts, workspace, skills and schedules, and the history of every chat, yours
among them. Let in only those you trust with that
([who may use it](../README.md#who-may-use-it)).

`SLACK_ALLOWED_USER_IDS` lets people in from `.env`, by member IDs with commas
between them, or with `*` the whole workspace. The Access page shows them, and
only `.env` changes them. An `.env` from before there were owners works as it is:
the owner is then the first of `SLACK_ADMIN_USER_IDS` who is also let in, or
without that list the first of `SLACK_ALLOWED_USER_IDS`. With `*` and no admins
there is no owner, and nobody can open the settings until you name one.

### The web app

`/wirebot config` and `/wirebot web` give the owner a link that signs a browser
in to Wirebot. Nobody else sees it, the agents neither. It works once and
expires after 5 minutes; the browser session lasts 12 hours. Set `PUBLIC_URL` to
an HTTPS origin or use the automatic quick tunnel. Without either,
`/wirebot config` opens a settings menu in the chat, for your eyes alone too, and
others are let in from `.env` alone. The schedules are the same list for everyone
let in; new ones speak in the private chat you asked for the link in.

## 4. Talk to it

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
  everything. `login`, `logout`, `config`, `web` and `restart` are the owner's,
  and work in a direct message only.
- Any other command goes to the chat's provider as written: `/wirebot compact`,
  or `@Wirebot /review` in a thread.
- A command always has its `/`. A plain "new" or "stop" is a message like any
  other.
- In a channel only you see what `/wirebot` answers. Each thread there is a chat
  of its own, so `/wirebot new`, `stop`, `model` and `schedules` typed in a
  channel only tell you where to write them.
- While the bot works, its message has a **Stop** button, which anyone let in
  there may press.

## Notes and limits

- **People who are not let in** cannot give the bot work or press its buttons.
  Whoever tries is told that its owner decides who may, where they alone see it
  and once an hour at most, and you then find them on the Access page. What they
  say in a thread is there for the agent to read. Before every scheduled run
  Wirebot checks that whoever it works for is still let in there.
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
