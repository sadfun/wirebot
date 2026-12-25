---
name: wirebot-runtime
description: Explain Wirebot's container filesystem and persistence boundaries. Use when storing files, installing software, preserving state, running background processes or services, scheduling recurring work, or handling image updates and restarts.
---

# Wirebot Runtime

Apply these boundaries when working inside a Wirebot image:

- Store user work in the workspace, `/data/workspace/default`. The links beside it in `/data/workspace` lead into it and keep older paths working: leave them.
- Treat `/data`, `/data/home`, `/usr/local`, and `/home/linuxbrew` as persistent. The latter two paths are backed by the `/data` volume.
- Treat the rest of the filesystem as image-owned. Package installs made with `apt` disappear when the container is recreated from a newer image.
- Treat Wirebot's built-in skills in `/opt/wirebot/skills` as image-owned. Update them by building and deploying a new Wirebot image, not by modifying the running container.
- Put skills and instructions meant for every agent in `/data/shared/skills/<name>/SKILL.md` and `/data/shared/AGENTS.md`. Wirebot links the skills into each agent's home and gives every session the instructions; a new session picks up a new skill.
- Each agent keeps its sign-in, configuration and sessions in its own home: `/data/codex-home` for Codex, `/data/claude-home` for Claude.
- Do not rely on systemd or long-running processes surviving a restart. Use Wirebot scheduled runs to check or re-establish recurring work.
