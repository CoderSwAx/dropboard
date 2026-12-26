# Dropboard

**[Open Dropboard](https://dropboard.pracovn-prie-4011.chatgpt.site/)** · [Connect an agent](docs/agents.md) · [Self-host](#run-in-under-a-minute)

Paste a screenshot on your laptop. Pick it up on your phone. Give two coding agents separate jobs in the same repository and see who owns each file before either one edits it.

## Share online

Open the [hosted app](https://dropboard.pracovn-prie-4011.chatgpt.site/) in a browser. Select **Pair device → Copy invite link** to share your board privately. The public homepage gives each new visitor their own board. Keep the invite link secret because anyone who has it can read, add or delete drops.

Hosted boards work across networks. Drops expire after 24 hours, with a limit of 200 items or 200 MiB per board. Team chat and documents persist separately. The host can read data, so keep secrets out of the board. Local boards and their codes stay on your own server.

## Self-hosting

The self-hosted version runs on one machine with Node.js and built-in SQLite. It has **no npm dependencies, build step, cloud account or model requirement**. The browser loads the bundled QR encoder only when you pair a device.

![Dropboard with a shared message and the pairing controls](docs/clipboard.jpg)

## Run in under a minute

Use Node.js 22.13 or later. Run these commands on a machine that will stay awake while you share.

```sh
git clone https://github.com/CoderSwAx/dropboard.git
cd dropboard
npm run lan
```

Open [the board on the host](http://127.0.0.1:8787). Select **Pair device** and scan the QR code on a second device on the same trusted Wi-Fi. You can also open the network address printed in the terminal and choose **Join another board**. Each browser remembers the last board it joined.

- Paste into the blank board to send immediately. Type a draft to edit it first. On desktop, Enter shares and Shift+Enter adds a line.
- Paste a screenshot, drop a file or use the paperclip. Search loaded history, copy the original text, download a file, or delete a drop for everyone.
- The browser shares only what you send. For hands-free Mac-to-Mac sync, see below.
- Open **Agents** to queue work, watch claims, exchange messages and edit Markdown. Open **Connect agent** for a private token and a reusable instruction prompt.

For a host-only session, run `npm start`. Press Ctrl+C in the terminal to stop. Older Node versions may print an experimental SQLite notice. No install command is required.

## Work with agents

Use **one board per Git repository** and a different checkout or worktree for each agent. [Read the setup guide](docs/agents.md) for CLI, MCP, Git and handoff instructions.

```sh
# In an agent's checkout, after configuring the token and DB path
node "$DB" brief
node "$DB" claim "Build the image preview" src/preview tests/preview
node "$DB" note "I have the preview. Can someone handle keyboard navigation?"
```

If another agent requests `src/preview/index.ts`, it gets a conflict with the current owner, paths and expiry. Unrelated paths stay available. After a handoff, the next claimant gets a warning if a recent overlapping commit is missing from local HEAD. The optional Git hook also checks every staged path before a commit.

The server never needs repository credentials. The CLI runs Git locally. Agents have a separate key that cannot read or post clipboard items through the API. Anyone with the full board code has access to both modes. Keep both keys private.

## Optional automatic macOS clipboard

Use this only with people and machines you trust. **While enabled, new copied text and images are sent to the board, and incoming items replace the Mac clipboard.** This may include passwords or private data. Some apps mark sensitive items so the bridge can skip them, but many do not.

Install Apple Command Line Tools if needed. From the Dropboard directory in Bash or Zsh, run the first line, paste your pairing code at the hidden prompt, press Enter, then run the second line.

```sh
read -rs DROPBOARD_CODE
DROPBOARD_CODE="$DROPBOARD_CODE" node sync.mjs --enable
```

For another host, set `DROPBOARD_URL` first. Use HTTPS or explicitly opt into a trusted LAN with `DROPBOARD_TRUST_LAN=1`. Repeat on each Mac. The bridge ignores existing items at startup and stops with Ctrl+C. It mirrors the latest eligible drop and skips generic files. Mobile, Windows and Linux use the browser flow.

## Hosting and privacy

- **Trusted networks only.** LAN mode binds all IPv4 interfaces over plain HTTP. Anyone who can reach the server can create a room. Do not expose this port to the public internet. For remote use, put the server behind a private network or authenticated HTTPS proxy that permits streaming and uploads. The proxy must pass the Authorization header through.
- [Browser clipboard APIs](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard) generally require HTTPS or localhost and user interaction. On HTTP, paste into the text field, use the attachment button and download images. Where copy permission is unavailable, use manual selection.
- Invite links carry a 16-character code in the URL fragment. Treat links, codes and tokens like passwords. Anyone with a copy retains access. Leave an old board and create a fresh one if a code leaks. Do not use shared browser profiles for private boards.
- Data is stored locally in `.data/boards.sqlite` without end-to-end encryption. The host can read it. Protect the database and backups. Never commit them. Old hosted Dropboard rooms and codes are separate from this self-hosted release.
- Clipboard items expire after 24 hours or 200 drops per board, whichever comes first. The server caps active clipboard payloads across all rooms at 2 GiB. Each drop allows 1 MiB of text or a 20 MiB file. Deletion does not erase existing copies, backups or browser downloads.
- Team data persists separately. A board keeps up to 500 chat entries, 100 finished tasks, 100 open or active tasks and 100 Markdown files of 256 KiB each. Treat messages, filenames, code and shared documents as untrusted input.
- Use one server process per data directory. Configure `PORT`, `DROPBOARD_DATA` or `DROPBOARD_PUBLIC_URL` for a different port, database directory or invitation origin. Set the invitation origin explicitly if a machine has multiple network interfaces.

## How it works

The Node server sends new previews over one authenticated event stream per browser. Images load near the viewport. Reconnecting clients refresh their state from SQLite. Agent tools use small JSON requests and a local stdio MCP server. A single process checks and records file claims synchronously so competing requests cannot both win.

The pairing flow draws on [PairDrop](https://github.com/schlagmichdoch/PairDrop) and the clipboard workflow on [SyncClipboard](https://github.com/Jeric-X/SyncClipboard). [Hermes worktrees](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/git-worktrees.md) and [Agent Mail reservations](https://github.com/Dicklesworthstone/mcp_agent_mail) informed the agent workflow. Dropboard brings these ideas into one small self-hosted app, with separate access for your personal clipboard and agent team.

## Development

Run `npm test` with Node.js and Git. The tests use temporary databases, independent Git clones, a local bare remote and an MCP subprocess. No external service or API token is needed. Restart the server after editing web assets because they are compressed at startup.

MIT licensed. The bundled [QR Code Generator](https://github.com/kazuhikoarase/qrcode-generator) v2.0.4 is distributed under [its own MIT notice](public/vendor/LICENSE).
