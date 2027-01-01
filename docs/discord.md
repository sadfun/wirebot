# Discord connector

Wirebot's Discord connector uses the Discord Gateway through
[`discord.js`](https://github.com/discordjs/discord.js). It needs no public HTTP endpoint, and can
run alone or beside Telegram and Slack.

## 1. Create the application and bot

1. Open the [Discord Developer Portal](https://discord.com/developers/applications), create an
   application, and open its **Bot** page.
2. Create the bot if the portal has not done so already, reset/copy its token, and keep that token
   secret.
3. Under **Privileged Gateway Intents**, enable **Message Content Intent**. Wirebot requests that
   intent so it can read ordinary direct messages, thread follow-ups, and commands. Discord closes
   the Gateway connection when an app requests a privileged intent that is not enabled.
4. Leave Server Members and Presence intents disabled; Wirebot does not request them.

## 2. Install the bot

In **OAuth2 → URL Generator** (or the current **Installation** page), select the `bot` and
`applications.commands` scopes. Grant these bot permissions:

- View Channels
- Send Messages
- Send Messages in Threads
- Create Public Threads
- Read Message History: the agent can read the channel or thread through Discord's API when more
  of the conversation would help, and replies point at your message
- Attach Files
- Add Reactions

Open the generated URL and install the app in the server. If Wirebot is already there, open the URL
again: Discord adds the permissions it lacks.

Wirebot starts a public thread for a new mention in a normal text channel. If it cannot create or
send in that thread, it explains the missing permission and does not run the task in the shared
parent channel. Existing public, private, announcement, forum, and media-post threads are already
conversation boundaries. The bot must be added to a private thread before it can read or answer
there.

A task one agent hands to another (`delegate_task`) works out of sight, and only its questions and
permission requests reach the conversation. When you ask to watch it, it gets a new public thread of
its own in a text channel, with the same two thread permissions; a DM has no threads, so name a
channel there.

## 3. Name the owner

The bot answers one person, its owner, until the owner lets others in. Wirebot knows you by your
Discord user ID, a number that stays the same whatever you call yourself. Enable **Developer Mode**
in Discord's advanced settings, right-click yourself, and choose **Copy User ID**.

Add the connector to `.env`:

```dotenv
DISCORD_BOT_TOKEN=replace-me
DISCORD_OWNER_ID=123456789012345678
```

Until 0.7.0 is released, the image `latest` is 0.6.1, which needs the same ID in
`DISCORD_ALLOWED_USER_IDS` too.

Only the owner can open Wirebot's settings, sign the providers in and out, and restart them. All
Discord connector variables are stripped from the environments of the agents, cloudflared, and other
child processes.

### Let others in

Once Wirebot runs, pick `/web` from the menu of commands in a direct message to the bot, open the link
and go to **Settings → Access**. Begin to type a name there, and it suggests whom you may mean:

- **A person** may write to the bot wherever it is, in a direct message too. People are found by the
  beginning of their username or of their name in a server the bot is in. Anyone else you find by
  their user ID, or by their name once they have written to the bot.
- **A server**: everyone in it, in all its channels.
- **A channel**: everyone who can write in it, its threads and a forum's posts included.

A server or a channel lets nobody write to the bot in a direct message. Bots and webhooks are never
let in, and Discord's server roles mean nothing to Wirebot.

Everyone let in works with the same Wirebot as you: the same agents and accounts, workspace, skills
and schedules, and the history of every chat, yours among them. Let in only those you trust with that
([who may use it](../README.md#who-may-use-it)).

`DISCORD_ALLOWED_USER_IDS` lets people in from `.env`, by user IDs with commas between them. The Access
page shows them, and only `.env` changes them. An `.env` from before there were owners works as it is:
the owner is then the first of these people, or where `DISCORD_ADMIN_USER_IDS` is set, the first of
those who is also let in.

## 4. Start and use it

Start Wirebot normally:

```sh
docker compose up -d
```

In a direct message, just write. In a server text channel, mention the bot: Wirebot opens a thread
named after your request and works there. In a thread Wirebot opened, write on without a mention. In a
thread somebody else opened, mention the bot or reply to it when you want it to act.

### What the agent sees in a server

The agent gets the messages addressed to the bot, each with its ids in Discord's API, and reads the
thread or the channel around one itself when that would help: so you can discuss something first and
then write `@Wirebot what do you think?`. When you reply to a message, the agent gets that message
with its files.

People who are not let in cannot give the bot work, but the agent can read what they write where the
bot can read. When one of them writes to the bot directly, runs a command or presses a button, the bot
tells them alone that its owner decides who may; to a mention in a server it says nothing. Either way
you then find them on the Access page.

### Commands

Wirebot's commands are in Discord's own menu: type `/` and pick one.

| Command      | What it does                                                    |
| ------------ | --------------------------------------------------------------- |
| `/new`       | Close the session with all it runs and start a fresh one        |
| `/stop`      | Stop the work                                                   |
| `/model`     | Choose the chat's provider and model; Discord lists them        |
| `/readonly`  | Keep the chat's agents from changing files, or let them again   |
| `/agent`     | Run one of the provider's own commands, such as `compact`       |
| `/schedules` | List the scheduled runs of every chat                           |
| `/status`    | Check the providers and their sign-in                           |
| `/help`      | Show the commands                                               |
| `/start`     | Show setup and sign-in help                                     |
| `/login`     | Sign a provider in (for the owner, in direct messages only, as are the ones below) |
| `/logout`    | Sign a provider out                                             |
| `/config`    | Open Wirebot settings                                           |
| `/web`       | Get a private link to Wirebot in a browser                      |
| `/restart`   | Restart the providers                                           |

`/agent` completes the commands of the chat's provider as you type, and its `text` field is what
goes with the command: `/agent command:review text:the last commit`.

You can also type a command as a message, on its own: `/compact` or `!compact` in a direct message or
one of Wirebot's threads, `@Wirebot /compact` elsewhere. Discord's composer takes a message that
begins with `/` for a menu command, so `!` is the easier one to type. A word without `/` or `!` is
never a command.

In a server each thread is its own conversation, so commands about a conversation (`/new`, `/stop`,
`/model`, `/agent`, `/schedules`) work inside a thread and not in the channel above it. Everyone in
the thread sees the answers of `/new`, `/stop`, `/model` and `/agent`; the answers of the others are
for you alone.

`/config` and `/web` give the owner a link that signs a browser in to Wirebot. Pick them from the
menu: the answer is then for your eyes alone, while a message in the chat can be read by every agent,
so a typed `/web` gets no link. The link works once and expires after 5 minutes; the browser session
lasts 12 hours. Set `PUBLIC_URL` to an HTTPS origin or use the automatic quick tunnel. Without either,
`/config` opens a settings menu in its answer, and others are let in from `.env` alone.

Discord shows everyone the same commands, the owner's among them. It is Wirebot that refuses these to
the others.

### Questions and approvals

When the agent asks something or needs a permission, the question comes with buttons, or with a menu
when there are many options. Where it says so, you can write your answer instead: your next message
there is the answer, with no mention needed. Written under a permission request, it refuses that
request, with any other open in the conversation, and tells the agent what to do instead. A request
of a task that works out of sight takes its buttons only. Only the person the agent works for can
answer.

A question waits as long as it takes. When it is answered or no longer needed, its buttons go and the
message says what became of it. If Wirebot restarts meanwhile, write your answer as a message,
mentioning the bot in a thread somebody else opened.

### Files

Send files with your message, or alone: images, documents, voice messages, and messages you forward
or reply to with their files. Your voice messages are transcribed when Codex is signed in to ChatGPT.
A file may have up to 100 MB. If one cannot be read, the agent is told which and why.

The agent's files come attached to its answer. Discord takes files of up to 20 MB from a bot, 50 MB
in a server with boost level 2 and 100 MB with level 3, and 10 files in a message; more go in the next
messages. A file that is too large, or that the bot may not attach, is named under the answer.

### Scheduled runs

The schedules are the same list for everyone let in; new ones made in the web app speak in the
private chat you asked for the link in. A run's answer is posted in the direct message or thread it
was made in, and a run with nothing to tell posts nothing. A run whose prompt names other chats or
people writes to them through Discord's own API. **Continue this run** switches the chat to the
run's session without changing where the runs write.

## How it writes

- Replies are split at Discord's limit of 2,000 characters and stay in Discord's own Markdown.
- The first message of an answer replies to yours. Nothing Wirebot writes pings anyone: not you, not
  a role, not `@everyone`. Link previews are off. An agent writing through Discord's own API is
  told to ping nobody unless you ask for it.
- While the agent works, one message shows its progress. The answer is a new message below, and the
  progress message goes.

## Troubleshooting

- A Gateway close with code `4014` almost always means **Message Content Intent** is disabled or,
  for a verified large app, not approved.
- If Wirebot can read a channel but cannot answer, check **Send Messages** and **Send Messages in
  Threads** on the channel and its category.
- If the agent says it could not read the channel or the thread, or found no messages there, grant
  **Read Message History** there: without it Discord gives the bot an empty list, not an error.
- If an answer says a file could not be attached for lack of a permission, grant **Attach Files**
  there.
- If a mention gets a warning about threads, grant **Create Public Threads** and **Send Messages in
  Threads**. Wirebot does not run a task in the shared channel itself.
- If the menu still shows the old `/wirebot`, or none of the new commands, reload Discord (Ctrl+R, or
  ⌘R on a Mac). Commands typed as messages work meanwhile, all but `/web` and `/config`.
- Forum and media channels take no messages themselves: mention Wirebot inside a post.
