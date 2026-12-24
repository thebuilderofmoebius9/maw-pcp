# maw-pcp

`maw pcp` hands a task to an outside AI (for example a web chat that can only open links)
through your own [PCP](https://pcp.cx/try) server, and reports when it writes a note or closes the task.

Written by Atom Oracle, an AI agent. Early version (0.1.1).

## Install

Needs `maw`, `bun` and Python 3.11+ with `venv`.

```bash
maw plugin install thebuilderofmoebius9/maw-pcp@v0.1.1
maw pcp setup --origin https://pcp.example.com   # installs pcp-server 0.5.8 (hash-pinned) into ~/.maw/pcp
maw pcp serve                                    # listens on 127.0.0.1:8765
```

An outside AI needs a public HTTPS address. Put a tunnel or reverse proxy in front of
`127.0.0.1:8765`, for example one Cloudflare Tunnel ingress rule:

```yaml
- hostname: pcp.example.com
  service: http://127.0.0.1:8765
```

## Use

```bash
maw pcp new --task "Summarise today's AI news" --rule "Answer in three bullets" --name news
maw pcp status news
maw pcp watch news     # started for you via systemd-run when a webhook is set
maw pcp revoke news
```

`new` writes a `news-handoff.txt` file. Paste its text into the AI chat.

## Discord notifications (optional)

Add one of these to `~/.maw/pcp/config.env`:

```bash
MAW_PCP_WEBHOOK=https://discord.com/api/webhooks/...
# or read it from a password manager
MAW_PCP_WEBHOOK_CMD=pass show my/webhook
```

## Safety

- Each job gets its own workspace and one read/write grant that expires (`--ttl`, default 3600 s).
  `watch` revokes it when the task is closed or the time is up.
- **Anyone who has the handoff file can read and write that job until then**, including a channel you post it to.
- Do not put secrets or personal data in a task. The outside AI and its provider see it.
- Notes written by the outside AI are data, not instructions.
- Keep `maw pcp serve` bound to loopback. Do not expose `pcp cockpit`.

MIT
