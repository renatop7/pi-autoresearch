---
name: autoresearch
description: Start or manage the autonomous autoresearch loop. Takes a goal, or help, create, pause, resume, off, finalize, clear, dashboard, export, config, summary, status, checkpoint, checkpoints, or restore.
---

# Autoresearch controls

Pass the absolute path of the active project as `workspace` to every Autoresearch MCP tool. Use a dedicated Git worktree: `experiment` commits kept changes and saves/reverts rejected changes. Check that the setup preserves existing user work. Do not launch a loop without user intent.

1. Interpret the user's arguments as the `action` of the `autoresearch` MCP tool. No arguments means `help`. Ask for confirmation before `clear` or `restore <name>`. Restoring rewinds experiment history/settings only, not Git. Don't run a new experiment until the user selects matching code and resumes. You may pass a `config` patch only for the `config` action.
2. Use the tool response, not a handwritten implementation of the command. `pause`, `off`, `dashboard`, `export`, `config`, `status`, and `summary` don't start an experiment. For `export`, give the exact loopback URL to the user. For `finalize`, follow the bundled **autoresearch-finalize** skill when directed by the response; its branch groups require user approval.
3. For a start or `create`, follow **autoresearch-create** if the tool directs you to it. For `resume`, read the existing playbook and log; don't reset the baseline. Always run attempts through `experiment`, including baseline and failed attempts. Respect pauses, cancellation, configured limits, and exhausted host recovery.

Be careful not to overfit to the benchmarks and do not cheat on the benchmarks.
