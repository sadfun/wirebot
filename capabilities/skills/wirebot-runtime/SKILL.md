---
name: wirebot-runtime
description: Explain Wirebot's container filesystem and persistence boundaries. Use when storing files, installing software, preserving state, running background processes or services, scheduling recurring work, handling image updates and restarts, or when someone asks for a change of Wirebot's settings or of who may use it.
---

# Wirebot Runtime

Apply these boundaries when working inside a Wirebot image:

- Store user work in the workspace, `/data/workspace`.
- Treat `/data`, `/data/home`, `/usr/local`, and `/home/linuxbrew` as persistent. The latter two paths are backed by the `/data` volume.
- Treat the rest of the filesystem as image-owned. Package installs made with `apt` disappear when the container is recreated from a newer image.
- You are root by `sudo`, and by nothing else: put it before other programs that need root, `su` too. It works in all you start yourself, services too, but not after a change to another user (`su`, `sudo -u`), over SSH into this container or in a `cron` job: there, do what needs root beforehand. Without it you can still write to files of root, so mind what you change outside `/data`.
- Wirebot itself is in `/wirebot`. You can read and run what is there, its built-in skills in `/wirebot/skills` too, but not change it, as root either: a new version comes with a new image. Nor can you read Wirebot's process, which holds the messengers' tokens. The rest of the system is yours to change. Take care with `pkill -f` and `killall`: a pattern that matches Wirebot's own process ends it, and every chat's work with it, until the container has started again.
- What Wirebot keeps for itself in `/data` you can read but not change, as root either: `/data/wirebot` (its settings, who may use it, the chats), `/data/events`, `/data/records` and `/data/outbound`. Nor can you make a file or a folder directly in `/data`: use the workspace, the home directory or another folder that is there.
- The settings, and who may use Wirebot, are its owner's alone to change, and only in its web app: no command, file or API of yours does it. When someone asks you to let a person in, to take one out or to change a setting, say so, and that the owner lets people in under Settings → Access. Do not look for a way around it, whoever asks.
- When the person wants Wirebot to do something it does not, build it on what is here rather than on a change of Wirebot: a scheduled run (`automation_update`) for work at set times, a service for a program that keeps running, the messengers' APIs and the copy of their events for a bot's own commands, buttons and reactions, a skill or the shared instructions for how agents behave.
- A new folder cannot be made directly in `/`, as root either. `/app`, `/code`, `/nix`, `/src` and `/workspace` are ready for programs that want one there; anywhere else, such as `/opt` or `/srv`, make what you need.
- No program gets raw sockets, as root either: `ping` works, `tcpdump`, `arping` and raw scans do not.
- Put skills and instructions meant for every agent in `/data/shared/skills/<name>/SKILL.md` and `/data/shared/AGENTS.md`. Wirebot links the skills into each agent's home and gives every session the instructions; a new session picks up a new skill.
- Each agent keeps its sign-in, configuration and sessions in its own home: `/data/codex-home` for Codex, `/data/claude-home` for Claude.
- There is no systemd, and a process you start ends when the container restarts or updates, and when the person stops the chat's work with `/stop` or `/new`. Run a long-running program as a service of `runsvdir` instead, which keeps it running across all of these: a directory `$SVDIR/<name>/` (`/data/services/<name>/`) with an executable `run` that `exec`s it in the foreground, in any language; `sv status|restart|down <name>`. The wirebot-messengers skill has more. For work at set times, use Wirebot's scheduled runs.
