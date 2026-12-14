# Configure, use, and update Ensemble + Jev

Start with one tool-capable coding model you already use. Leave rotation off until you have seen a teammate complete a task. If you need a backup, add a second model to the same tier. For a shared project, pin the router to a full Git commit SHA so everyone gets the same version and can roll back to the same commit.

## 1. Configure the target project

Register the plugins in `opencode.json(c)`: Ensemble first, then `opencode-ensemble-jev`. See the [local directory example](../examples/opencode.json) and [installation steps](../README.md#install-and-try-it). If Ensemble is registered globally, don't add it again. Use global settings or commit the project's OpenCode configuration so child worktrees can load both plugins.

Put **model selection rules** in `.opencode/ensemble-jev.json` in the main checkout of the **project the team will work on**. This file takes strict JSON without comments. Replace `provider/model` below with the exact ID from `/models`:

```json
{
  "models": { "fast": ["provider/model"] },
  "routing": { "mode": "adaptive", "modelRotation": "off" }
}
```

One tier is enough to get started: at spawn, if the requested tier is empty, the router checks other permitted tiers. As you add models, use `fast` for documentation and exploration, `balanced` for implementation, and `strong` for more demanding changes. A project's model list **replaces** the global list for that tier. The [full example](../examples/ensemble-jev.json) shows the other settings.

| Goal | Setting and expected behavior |
|---|---|
| Prefer one model and keep a backup | List both in the same tier, preferred model first. Leave `routing.modelRotation` set to `"off"`. An eligible availability failure lets the router try the backup in the same child session. A running teammate cannot fail over to another tier. |
| Alternate between equivalent models | Set `routing.modelRotation` to `"round-robin"`. With two models available in the tier, two consecutive router-selected spawns accepted for the same lead use different models. Previews and subsequent messages do not advance rotation. |
| Reduce routing costs | Start with `routing.mode` set to `"economy"`. `budget.maxTier` caps the coding-model tier at spawn. `budget.maxCalls` and `budget.maxCostUsd` apply to Jev assessments in one plugin instance. To cap the teammates' generation costs, use the coding provider's billing controls. |

`jev.model` answers questions about tasks; it is separate from the model that does the work. To use Jev, make `OPENROUTER_API_KEY` available to the **OpenCode server process**. Without it, the router uses local policy; you still need access to the selected coding model. Run `/reload` after editing `ensemble-jev.json`.

## 2. Try one task

1. **Preview:** “Show `jev_status`. Then call `jev_evaluate` for ‘check the README links’ without creating a team.” Look for your ID in `available` and an allowed model in the assessment. A preview creates no teammate but can use a Jev call.
2. **Run:** “Create an Ensemble team and one teammate to check the README links. Leave `team_spawn.model` unset. Ask for a list of broken links without editing any files.” Describe the result you need and let the router choose the model. For tasks that edit files, keep `parallelism.requireWorktreeForWriters` set to `true`.
3. **Check the result:** Ask the lead for `jev_decisions` and the teammate's report. `spawn_state: "selected"` means the router chose a model; `"spawned"` means Ensemble accepted the spawn. Read the report for the outcome of the task. A `deep` review recommendation for a migration tells the lead to arrange a separate review; it does not spawn a reviewer.

**Use a specific model** by setting `team_spawn.model`. An unavailable or disallowed ID produces an error rather than a silent substitution. To change an existing teammate's model, the lead can set `team_message.model`. Omitting the text or passing `text: ""` changes the model for the next turn without waking the teammate; nonempty text also sends a message. An explicit change disables automatic failover for that session.

### Troubleshooting

- **`invalid-config`:** Check JSON syntax, field names, and values in both the global and project files, then run `/reload`. **`available: []`** means something different: none of the enabled tool-capable models matched your lists. Compare each full `provider/model` ID with `/models`.
- **The model changed during a task:** With telemetry enabled, look for `decision_type: "model-fallback"` in `decisions.jsonl` under the `auditDirectory` reported by `jev_status`. Compare `previous_model`, `selected_model`, and `outcome`. The lead's `jev_decisions` shows records for the lead's session; a child's runtime error is recorded under the child's `session_id`. Don't repeat `team_spawn` to retry generation: the first call may already have created a teammate and a worktree.

<a id="update"></a>
## 3. Update or roll back

Find the router's entry in `plugins`. An absolute directory path means OpenCode loads a local checkout; `github:…` or `git+https:…` identifies a Git package. Update between tasks: reloading resets the instance's rotation cursor and counters. Check the [tested OpenCode, Ensemble, and SDK versions](compatibility.md) before changing versions.

**Local directory.** Open a terminal in the plugin directory named in `plugins` and run `git status --short --branch`. The commands below assume a clean `main` tracking `origin/main`. If you have local changes, save them separately or use a clean clone: a commit SHA cannot restore uncommitted files.

```sh
git rev-parse HEAD          # Save the full SHA for rollback.
git pull --ff-only
bun install --frozen-lockfile
bun run typecheck && bun test
```

Continue only if each command succeeds. OpenCode loads TypeScript from the directory; there is no `dist` build step. To **roll back**, run `git switch --detach PREVIOUS_SHA` with the SHA you saved, then `bun install --frozen-lockfile` and `/reload` in OpenCode. Your `main` branch is still there; use `git switch main` to return to it.

**Git package pinned to a SHA (recommended for teams).** Save the current `plugins` entry. In that same entry, replace only the SHA after `#` with the full SHA of a tested commit already pushed to the remote, as in `github:allcupsnotinprivate/opencode-ensemble-jev#FULL_COMMIT_SHA`. Save the file and run `/reload`. To roll back, restore the previous entry. Don't add a second copy of the router. A Git installation cannot pick up uncommitted changes from a developer's checkout.

**Git package tracking a branch.** If the global configuration intentionally follows `#main`, OpenCode can update the package automatically. To check for updates and update just this plugin manually, pass the exact target from your configuration:

```sh
opencode plugin check 'github:allcupsnotinprivate/opencode-ensemble-jev#main'
opencode plugin update 'github:allcupsnotinprivate/opencode-ensemble-jev#main'
```

These commands skip local directories and exact SHAs. To stay on a known working version, replace `#main` with its full commit SHA. See [OpenCode's package update rules](https://opencode.ai/docs/plugins#manage).

**Verify the update or rollback:** In the target project, run `/reload`, then repeat `jev_status` and the preview from step 2. Check `available`, `mode`, `modelRotation`, and the selected model. If you changed the OpenCode or Ensemble version, run one real spawn and get the teammate's report: a preview tests selection, not execution. Keep your project's `.opencode/ensemble-jev.json`; there is no need to copy it from `examples/` again.
