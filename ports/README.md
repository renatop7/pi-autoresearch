# Autoresearch for Claude Code, Codex, and Antigravity

These local plugins share the [Pi extension's](https://github.com/davebcn87/pi-autoresearch) experiment engine and lifecycle reducer. They use stdio MCP for tools, native hooks for continuation, and bundled skills for setup, hook authorship, and finalization. No Pi installation, API credentials, or service is needed by the plugin itself.

## Install

From the fork's `ports/multi-harness` branch (or an unpacked port bundle):

```bash
git clone --branch ports/multi-harness https://github.com/renatop7/pi-autoresearch.git
cd pi-autoresearch
# Build only from source; the generated plugin directories are self-contained.
npm ci
npm run build:ports
```

Use Node.js 22+, Bash, and Git on a local macOS/Linux machine. Put them on the harness's `PATH`. Start the harness in a **dedicated Git worktree**; the plugins execute trusted benchmark/check/hook scripts and intentionally commit or revert code. Don't load them in an untrusted workspace or on a worktree with unrelated edits. MCP subprocesses can have different OS permissions from the harness's sandboxed shell tools. Keep host trust and permissions enabled; no bypass flags are required.

| Harness | Install / load | Invoke |
| --- | --- | --- |
| Claude Code | `claude --plugin-dir /absolute/path/to/dist/claude-code` | `/autoresearch:autoresearch <goal>` (or select the skill in `/` autocomplete). |
| Codex | `codex plugin marketplace add /absolute/path/to/dist`, then `codex plugin add autoresearch@autoresearch-local`. Restart Codex, review and trust its hooks via `/hooks`. | `$autoresearch` or select the skill in the picker. |
| Antigravity | `agy plugin validate --strict /absolute/path/to/dist/antigravity`, then `agy plugin install /absolute/path/to/dist/antigravity`. Restart your session. | `/autoresearch` or select the bundled skill. |

A plain-language request is portable: **“Use autoresearch to reduce integration-test runtime without modifying tests or reducing coverage.”** Use an invariant, representative workload and independently check that the code still does equivalent work. The plugin measures what the script reports; it cannot certify that a benchmark is representative or honest.

## Operate

- `create <goal>` or `<goal>` starts a loop; `pause`, `off`, `resume`, `clear`, and `finalize` manage its lifecycle. `finalize` proposes independent branch groups and requires user approval before creating them.
- `dashboard` shows the textual dashboard; `export` returns a loopback URL for the live dashboard, charts, and share cards; `status` shows the current mode and run stats. The URL lasts as long as the MCP process (or foreground `control … export` process).
- `checkpoint <name>` saves the log and current settings, `checkpoints` lists saved names, and `restore <name>` rewinds them while retaining a backup of the previous history. Restore pauses the loop and does **not** switch Git commits or branches.
- `config` reads live settings. To update settings without resetting the baseline, use the `autoresearch` tool with `action: "config"` and a `config` patch (e.g. `{"selectionStrategy":"pareto","objectiveWeights":{"latency":2}}`). `summary` reconstructs a bounded recovery context from the playbook, ideas, and the run log.
- `experiment_set` and `experiment` carry the upstream arguments; all tools additionally take the absolute project `workspace` (before any `workingDir` override). Honor the harness's MCP timeouts as well as the per-tool benchmark/check timeouts; set a sufficiently long **host** tool timeout for long experiments.
- The worktree's `.auto/log.jsonl` is authoritative and compatible with upstream dashboards and `finalize.sh`. `.auto/portable-state.json` stores only the port's lifecycle cursor and current conversation ownership. Neither is committed. Use one active conversation per worktree. Switching harnesses or opening a new conversation requires an explicit `resume`; it adopts the worktree state without resetting the baseline. Don't run Pi and a port concurrently against the same worktree.
- To stop while a tool is running, interrupt in the host. If it doesn't report the cancellation to the plugin, use `pause` explicitly. From another terminal use `node /path/to/plugin/extensions/pi-autoresearch/host.mjs control "$PWD" pause`. `--help` is the `help` action, not a separate CLI flag. If a hard kill leaves a lock, the busy error prints the path; remove it only after confirming the owning process and benchmark children are gone.

### Optional Claude Code status line

Use the supported [status line setting](https://code.claude.com/docs/en/statusline) with a fixed, installed path. Merge this into your own settings (don't replace an existing status line without checking):

```json
{
  "statusLine": {
    "type": "command",
    "command": "node '/absolute/path/to/dist/claude-code/extensions/pi-autoresearch/host.mjs' statusline"
  }
}
```

## Parity and host limitations

| Capability | Port behavior |
| --- | --- |
| Scalar, weighted geometric mean, full Pareto; confidence, monitor-only objectives, noise guards, regression floors | Same engine and JSONL format, not an approximation. |
| Baselines, timing, checks, full logs, Git commits, saved attempts, frontier branches, revisit/ignore/learning, before/after hooks and finalization | Same implementation; scoped to the root of a dedicated Git worktree. |
| Continue only after measured progress, explicit pause/resume, failure and iteration limits | Same state machine; supported `Stop` hooks request another turn. Hosts still control permission prompts, retries, tool timeouts, and whether a continuation is accepted. |
| Cancel and errors | MCP cancellation cancels an in-flight benchmark; Codex `Interrupt`, Claude `PostToolUseFailure` (when marked interrupted) and `StopFailure`, and Antigravity termination reasons cover host-reported cases. No host-independent interception of every Esc, retry, or error. |
| Recognition of native fork/rewind | **Not Pi-native:** the hosts don't expose equivalent extension-owned transcript records and branch/rewind transactions. Native forks share the worktree log. Use named checkpoints to restore a history explicitly, or use separate worktrees for independent searches. |
| Compaction | Deterministic state summaries can be read anytime; `compactEvery` supplies a summary at an eligible Stop continuation rather than rewriting the transcript. Claude and Codex expose native compaction hooks; host compaction remains authoritative. No artificial context-window reset or direct `compactAtPercent`/`compactAtTokens` triggers. |
| Embedded widgets, fullscreen overlay, keybindings, dynamic tool visibility | Live browser dashboard and share cards, text dashboard/config tools, and optional Claude status line. No Pi editor widget/keybindings. MCP tools remain discoverable; `experiment` refuses execution while off. |

Host interfaces: [Claude Code hooks](https://code.claude.com/docs/en/hooks) and [plugins](https://code.claude.com/docs/en/plugins), [Codex hooks](https://developers.openai.com/codex/hooks) and [plugins](https://developers.openai.com/plugins/build/plugins), [Antigravity hooks](https://antigravity.google/docs/hooks/) and [plugins](https://antigravity.google/docs/build-plugins/).
