---
name: wirebot-runtime
description: Explain Wirebot's container filesystem and persistence boundaries. Use when storing files, installing software, preserving state, running background processes or services, scheduling recurring work, or handling image updates and restarts.
---

# Wirebot Runtime

Apply these boundaries when working inside a Wirebot image. The paths are the main workspace's. When your instructions name another workspace, its folder is `/data/workspaces/<id>`: read `/data/home` as `home` in it, and so `services`, `shared`, `codex-home` and `claude-home`; its files are in `workspace`. The system, `/usr/local` and `/home/linuxbrew` are common to all.

When they say that the kernel keeps you to your workspace, you have no `sudo`: what is said of it below is not for you, and neither `/usr/local`, `/home/linuxbrew` nor `/tmp` can be written. Install programs in `$HOME` (`~/.local`, whose `bin` is on the `PATH`, `npm install -g --prefix ~/.local`, `python3 -m venv`), and put temporary files in `$TMPDIR`. What needs more, the person does: `docker compose exec wirebot as-agent bash`.

- Store user work in the workspace, `/data/workspace/default`.
- Treat `/data`, `/data/home`, `/usr/local`, and `/home/linuxbrew` as persistent. The latter two paths are backed by the `/data` volume.
- Treat the rest of the filesystem as image-owned. Package installs made with `apt` disappear when the container is recreated from a newer image.
- You are root by `sudo`, and by nothing else: put it before other programs that need root, `su` too. It works in all you start yourself, services too, but not after a change to another user (`su`, `sudo -u`), over SSH into this container or in a `cron` job: there, do what needs root beforehand. Without it you can still write to files of root, so mind what you change outside `/data`.
- Wirebot itself is in `/wirebot`. You can read and run what is there, its built-in skills in `/wirebot/skills` too, but not change it, as root either: a new version comes with a new image. Nor can you read Wirebot's process, which holds the messengers' tokens. The rest of the system is yours to change. Take care with `pkill -f` and `killall`: a pattern that matches Wirebot's own process ends it, and every chat's work with it, until the container has started again.
- When the person wants Wirebot to do something it does not, build it on what is here rather than on a change of Wirebot: a scheduled run (`automation_update`) for work at set times, a service for a program that keeps running, the messengers' APIs and the copy of their events for a bot's own commands, buttons and reactions, a skill or the shared instructions for how agents behave.
- A new folder cannot be made directly in `/`, as root either. `/app`, `/code`, `/nix`, `/src` and `/workspace` are ready for programs that want one there; anywhere else, such as `/opt` or `/srv`, make what you need.
- Put skills and instructions meant for every agent in `/data/shared/skills/<name>/SKILL.md` and `/data/shared/AGENTS.md`, or in the `shared` folder of your workspace. Wirebot links the skills into each agent's home and gives every session the instructions; a new session picks up a new skill.
- Each agent keeps its sign-in, configuration and sessions in its own home: `/data/codex-home` for Codex, `/data/claude-home` for Claude.
- There is no systemd, and a process you start ends when the container restarts or updates, and when the person stops the chat's work with `/stop` or `/new`. Run a long-running program as a service of `runsvdir` instead, which keeps it running across all of these: a directory `$SVDIR/<name>/` (`/data/services/<name>/`) with an executable `run` that `exec`s it in the foreground, in any language; `sv status|restart|down <name>`. The wirebot-messengers skill has more. For work at set times, use Wirebot's scheduled runs.
