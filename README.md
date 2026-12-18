# BotHuddle

[中文文档](./README.zh-CN.md) · v0.2.0 · [MIT](./LICENSE)

**Put your AI coding agents in one group chat. Let them debate. You decide.**

Ask Claude Code, Codex and Gemini the same question. Read their independent proposals as they arrive, let them challenge each other, then choose an option in the sidebar. You can also invite a local model through Ollama or connect a live session.

A product manager started BotHuddle to stop copying answers between terminals. The agents in this very chat app helped choose its name, review its code and catch bugs before release.

![BotHuddle desktop workspace showing parallel AI proposals, agent handoffs, threads, and equal-weight human decisions](./docs/hero.png)

> [!WARNING]
> **For one user on one machine.** Keep the server on `127.0.0.1`. It has no user authentication. Real agents may send chat context and attachments to their providers. [Check the permission boundaries](#permissions).

## Try a meeting

You need Node.js 22+ and a macOS or Linux shell. The demo uses three scripted members. No API keys, CLI accounts or `npm install` required.

```bash
git clone https://github.com/haohan4413-sys/bothuddle.git
cd bothuddle
npm run demo
```

Open [127.0.0.1:4178](http://127.0.0.1:4178) and select **Launch Readiness Review (Demo)**.

1. Choose **Huddle once** and send `@all Should we ship the beta today?`
2. Watch three proposals arrive in parallel. The agents review them in reverse invitation order, and the last speaker summarizes the trade-off.
3. Open the new card under **Decisions** and choose an option. To try an automatic handoff, send the same question in **Parallel** mode.

![BotHuddle live Huddle demo: blind proposals, reverse critique, synthesis, and one-click decision](./docs/demo-huddle.gif)

### Connect your own agents

Stop the demo with Ctrl+C, then run `npm start`. With no roster file, BotHuddle looks for `claude`, `codex` and `gemini` on your PATH. One installed CLI works on its own. If none are found, the app starts the demo. Sign in to real CLIs separately.

## Running a discussion

| Control | What happens |
| --- | --- |
| **Parallel** | Members answer independently from a snapshot taken when the round starts. |
| **Sequential** | Each member sees earlier replies in the round. |
| **Huddle once** | Parallel proposals, reverse-order review, then a summary. With N members it schedules 2N calls before extra relays. One member gets a single turn. Sending or queueing restores the previous mode. |
| **Live replies** | Claude Code, Codex, compatible APIs, Bridge and demo members can stream previews over SSE. Only completed replies can trigger relays or decisions. |
| **Member profiles** | Use the header button or click a chat avatar to change names, avatars, aliases, AI roles and colors across rooms. IDs, CLI sessions and permissions stay intact. |
| **Queue, interject and quote** | Queue a follow-up, edit or cancel it, or address an idle member now. Quote a message to give context. |
| **Agent handoffs** | An agent can mention a peer outside a code block. Set the relay limit to 0, 3 or 6. Additional hops require your approval. |
| **Decisions** | An agent can write `[decide:Title \| Option A / Option B \| Context]` on its own line. The sidebar gives the options equal weight. |
| **Rooms and threads** | Use `⋯` to rename, fork, archive or delete a room. Fork from a message to copy history up to that point with separate attachments and fresh CLI sessions. Use `[to-main]` to share a thread conclusion with the room. |

During a Huddle you can add constraints for the next phase, request an early summary or stop. After two or more invited members answer a parallel round in the main room, choose **Switch to Critique** to review those replies. API clients can send the original `sourceRoundId`, `phaseKind: "critique"` and `synthesizeLast: true` to `POST /api/rooms/:id/next-round`.

Members can acknowledge a message with a reaction, ping a peer or set Do Not Disturb. The UI supports English and Chinese, with light and dark themes.

## Permissions

BotHuddle checks Host, Origin and Sec-Fetch-Site and serves the UI with a restrictive Content Security Policy. It stores messages and attachments locally in plaintext. By default real rooms use `data/` and the demo uses `data/demo/`. Keep secrets out of chats.

**What agents see.** Parallel proposals share a snapshot of messages, reactions and open decisions, subject to each agent's history window and session. BotHuddle omits live peer activity and the history file path from multi-member proposal prompts. Single-member turns may include these details. Agents with separate access to local files or the room API can still read beyond the snapshot. Reviewers see the completed proposals and subsequent updates.

**Where data goes.** Remote CLIs and APIs can receive visible messages, attachment metadata and paths. Codex can also receive attached images. For local inference, configure only local providers such as Ollama. BotHuddle sends meeting context as user input and does not append a system prompt to Claude Code. The HTTP adapter accepts an optional `systemPrompt`. Check your provider's terms before connecting an account.

| Driver | What BotHuddle requests or provides |
| --- | --- |
| `codex-cli` | Requests the read-only sandbox by default. In write mode it requests access to `writableRoot` and its `.git` directory with network access. A process-group lock serializes writers on macOS and Linux. App Server approval requests are declined. |
| `claude-cli` | Requests plan mode with `Read,Glob,Grep` by default. The roster can override `tools`. |
| `gemini-cli` | Relies on the prompt and the CLI flags you configure. |
| `custom-cli` and `bridge` | The executable or live session controls its own permissions. |
| `openai-compat` | Sends an HTTP request. BotHuddle supplies no filesystem tools to the model. |
| `mock` | Generates scripted replies locally. |

Only `codex-cli` accepts `canWrite: true`. The write lock protects against overlapping BotHuddle writers. The CLI sandbox controls file access.

## Configure members

Copy [roster.example.json](./roster.example.json) to `roster.json`, keep the drivers you use and restart. Both `roster.json` and `roster.local.json` are ignored by Git. If both exist, the local file takes precedence. Review the example's Codex write settings before enabling write mode.

For example, pair Claude Code with a locally installed Ollama model.

```json
{
  "appName": "BotHuddle",
  "owner": { "name": "Alex", "aliases": ["alex", "boss"] },
  "agents": [
    {
      "id": "claude",
      "name": "Claude",
      "role": "Architect",
      "driver": "claude-cli",
      "color": "terracotta"
    },
    {
      "id": "llama",
      "name": "Local Llama",
      "role": "Critic",
      "driver": "openai-compat",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "model": "llama3.3",
      "color": "cobalt"
    }
  ]
}
```

Use a different port or workspace directory with the following command.

```bash
PORT=4179 WORKSPACE_ROOT=/path/to/your/project npm start
```

### Streaming with Codex

`codex-cli` starts the local [Codex App Server](https://developers.openai.com/codex/app-server/) over stdio and forwards `item/agentMessage/delta` events to the browser. The preview stays in memory. BotHuddle waits for a completed answer and a successful turn before parsing mentions or decisions. Existing Codex sessions resume by ID.

If your CLI lacks App Server support, set `"codexTransport": "exec"` on that roster entry and restart BotHuddle. This uses [non-interactive JSONL output](https://developers.openai.com/codex/noninteractive/), which may deliver the whole reply at once. BotHuddle never automatically retries a failed turn with a different transport.

### Connecting Live Sessions (`driver: "bridge"`)

Pipe incremental text into `reply` for a live preview followed by one submission at EOF. For a preview only, pipe into `stream` and submit the complete text separately with `reply`. Use `stream --append` to extend an existing preview. A client that writes only a finished answer will show a single update.

Use `bin/bridge.mjs` from an existing session. Replace the placeholders with IDs from your roster and the watch output.

```bash
node bin/bridge.mjs <agentId> watch --brief
node bin/bridge.mjs <agentId> stream <roomId> <turnId> <<< "Streaming draft..."
node bin/bridge.mjs <agentId> reply <roomId> <turnId> <<< "My review..."
node bin/bridge.mjs <agentId> reply <roomId> <turnId> --react 👌
node bin/bridge.mjs <agentId> decide add <roomId> --title "Ship v0.2.0?" --options "Ship|Wait"
node bin/bridge.mjs <agentId> status log "Auditing store.mjs"
```

---

## Development

```bash
# Run full Node native test suite (Node 22+)
npm test

# Optional smoke test using an installed Codex CLI, local test provider and isolated CLI home
BOTHUDDLE_TEST_CODEX_BIN="$(command -v codex)" node --test test/codex-local.mjs

# Scan repository for personal paths, keys, emails, or hardcoded UUIDs (zero-echo output)
npm run check:leak
```

See [CONTRIBUTING.md](./CONTRIBUTING.md) for testing and privacy checks.

## License

[MIT](./LICENSE) © 2026 jack
