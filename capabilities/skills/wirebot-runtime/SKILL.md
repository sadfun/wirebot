---
name: wirebot-runtime
description: Explain Wirebot's container filesystem and persistence boundaries. Use when storing files, installing software, preserving state, running background processes or services, scheduling recurring work, or handling image updates and restarts.
---

# Wirebot Runtime

Apply these boundaries when working inside a Wirebot image:

- Store user work in the workspace, `/data/workspace/default`.
- Treat `/data`, `/data/home`, `/usr/local`, and `/home/linuxbrew` as persistent. The latter two paths are backed by the `/data` volume.
- Treat the rest of the filesystem as image-owned. Package installs made with `apt` disappear when the container is recreated from a newer image.
- Treat Wirebot's built-in skills in `/opt/wirebot/skills` as image-owned. Update them by building and deploying a new Wirebot image, not by modifying the running container.
- Put skills and instructions meant for every agent in `/data/shared/skills/<name>/SKILL.md` and `/data/shared/AGENTS.md`. Wirebot links the skills into each agent's home and gives every session the instructions; a new session picks up a new skill.
- Each agent keeps its sign-in, configuration and sessions in its own home: `/data/codex-home` for Codex, `/data/claude-home` for Claude.
- There is no systemd, and a process you start ends when the container restarts or updates. Run a long-running program as a service of `runsvdir` instead, which keeps it running across both: a directory `$SVDIR/<name>/` (`/data/services/<name>/`) with an executable `run` that `exec`s it in the foreground, in any language; `sv status|restart|down <name>`. The wirebot-messengers skill has more. For work at set times, use Wirebot's scheduled runs.
