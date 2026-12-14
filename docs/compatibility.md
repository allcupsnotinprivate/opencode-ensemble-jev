# Compatibility report — 2026-12-08

**Tested locally:** macOS arm64, Git, OpenCode CLI 2.4.0, Plugin SDK 2.3.2, `@hueyexe/opencode-ensemble@0.21.5`, and Bun 1.4.5 (via `npx`). An earlier test matrix ran on OpenCode 2.3.2. The CI workflow targets Linux; the observations below come from local runs, not GitHub Actions.

## What the tests observed

| Scenario | Evidence |
|---|---|
| Code Mode (`--probe`) | A minimal V2 plugin changed `event.input.model` in `execute.before` for a nested `tools.team_spawn` call. The generation endpoint received `model: "probed"` from the real child session. |
| Both plugins, no Jev key | Neither spawn specified a model. The endpoint received `strong` for a migration and `fast` for documentation. The JSONL audit recorded `missing-key`. |
| Injected Decisions response (`--decisions`) | With the same tasks and only the Jev transport replaced, the endpoint received `balanced` and `strong` instead. The audit recorded `accepted-tier`, confidence, and cost. |
| Isolation and merge | `git worktree list` showed two teammate checkouts. The first teammate used the real `shell` tool to write and commit a file on its branch. The lead checkout had no such file before merge. The fixture called `team_status`, `team_results`, `team_shutdown`, and `team_merge`, then checked the merged contents. |
| Failure advice and completion review | Two `team_claim` calls for a nonexistent task produced a tactical audit record. A completion report via `team_message` for a high-risk change produced a separate `deep` review recommendation and an instruction for the lead. |
| Worktree creation fails (`--broken`) | The worktree fixture threw an error. Ensemble continued the spawn, but the writer's request contained the isolation failure message and no tools. |
| Invalid configuration (`--invalid`) | With invalid JSON, `jev_status` reported `invalid-config`, the nested `team_spawn` was rejected, and Git showed no new worktree. |
| Multiple tasks in one session | One child completed two board tasks. `team_tasks_complete` produced separate review recommendations based on the documentation and migration descriptions. The report for the original assignment was handled separately. |
| Rotation (`--rotation`) | Two documentation spawns shared the fast pool. Requests reached `fast` and then `fast-b`, matching the strategic audit records. |
| Runtime failover (`--failover`, `--failover-404`) | The first primary request to `fast` returned `503` or `404`. The retry and later requests went to `fast-b`. The audit recorded `model-fallback`; the count stayed at two accepted spawns and two teammate worktrees. |
| Explicit change after failover | After `fast` switched to `fast-b`, the lead sent a message with `team_message.model` set to `fixture/fast`. Later generations used `fast`; there was no second failover. |
| Model change without a message | In the same scenario, `model: "fixture/balanced"`, `text: ""`, and `force: true` returned Ensemble's model-update confirmation. The endpoint received no requests for `balanced`: the change did not wake the teammate. |
| Approval fails after a model update (`--partial-model-change`) | Ensemble accepted `fixture/fast` and then rejected `approve` because the recipient had no plan pending. The next ordinary message still used `fast`; the router did not restore `fast-b`. |

The local generation endpoints return scripted tool calls. OpenCode and Ensemble execute the tools and handle child sessions, permissions, directory changes, and Git merges.

Additional checks covered task-specific review instructions in the lead's request, queue recovery without another worker turn, independent cancellation for callers sharing a cached assessment, and rejection before a Decisions call when the catalog is empty. The stricter response-distribution validation also passed a separate live OpenRouter smoke test. See the [verification commands](../README.md#verification-and-development).

**Why check the effective directory?** On the tested versions, a child could start in the parent's directory even after Git created its worktree. When the directories match, the router takes the absolute checkout path from the permissions Ensemble assigned, resolves it with `realpath`, checks it against Git's worktree list, and calls `ctx.session.move` before the first task. It checks the plugin and session locations again before tool dispatch. If the worktree was not created, the writer gets no tools. Rerun the end-to-end matrix after upgrading Ensemble: this behavior depends on its integration with the host.

## Sources

- OpenCode: [server hooks and tools](https://opencode.ai/docs/build/plugins/server), [package format](https://opencode.ai/docs/build/plugins), [load order](https://opencode.ai/docs/plugins), and [model references](https://opencode.ai/docs/models/). In the pinned SDK, `model.list()` returns its entries in `.data`; some documentation examples differ.
- [Ensemble source revision examined](https://github.com/hueyexe/opencode-ensemble/tree/f52c2afa305777b43026b1cdbc04502defa1a7fd): `src/v2-tools.ts`, `tools/team-spawn.ts`, `v2-client.ts`, `watchdog.ts`, `rpc.ts`, and `tools/team-{merge,shutdown}.ts`. `args.model` takes precedence; the adapter calls `switchModel` before the prompt. The public RPC provides a member summary, not a transactional spawn API.
- [Jev Router source revision examined](https://github.com/drmaas/jev-router/tree/3c920e949d0b17b0b06c8fab9cd52d36f146ab2a): bounded choices, confidence thresholds, and error signatures informed this independent implementation.
- [OpenRouter Decisions contract and example](https://openrouter.ai/docs/guides/community/jev-tutorial) and [TypeSafe primitives](https://docs.typesafe.ai/primitives).

## Known limits

- **Dependency overrides:** Use the repository root and `bun install --frozen-lockfile` for the tested dependency tree. The overrides select patched transitive packages, including the legacy SDK's beta Effect dependency without replacing the V2 SDK's stable Effect. Package managers normally apply only the consumer root's overrides; separately installed Ensemble and the OpenCode binary have independent dependency trees. Audit those installations separately.

- **Live API evidence:** `tests/live/openrouter.ts` used a real key. The Decisions API accepted a batch of `choice`, `score`, and `noul` questions for `typesafe/jev-1.13`. For a synthetic documentation task it returned `fast`, confidence `0.98`, and `usage.cost` of $0.00002415. The Ensemble end-to-end test uses a test transport. One live request does not establish routing accuracy.
- **Failover:** Selection normally happens at spawn. Runtime failover calls `switchModel` from the retry hook in the same router-selected session. It handles eligible initial HTTP errors and pre-response transport failures or timeouts. After streaming begins, transport failures follow the host retry policy to avoid duplicating tool calls. The catalog can rule out a known `provider.no-route`; it cannot guarantee provider initialization. The hook treats any explicit `model` argument as a user selection because it cannot tell who supplied it.
- **Deployment:** Both plugins must be active in the specified order at the relevant location. Use global settings or commit the project configuration. The worktree check is not a Git sandbox or a defense against arbitrary user code.
- **State and retention:** Budgets, duplicate suppression, and rotation cursors are per instance, not shared across all worktrees or processes. Runtime model state also uses plugin storage. JSONL history persists, but `jev_status` and `jev_decisions` do not reconstruct their counters and buffers after a reload. Rotate the log file separately.
- **Task interpretation:** The task and risk heuristics recognize English and Russian. Without an explicit completion report or board operation, the router does not treat the work as confirmed complete. For large task batches, the initial assessment covers at most `maxAgents` tasks.
- **Untested:** Windows, later OpenCode versions, installing a published revision by Git URL, and long-running real stalled sessions. Publishing is not automated.

## Next steps

1. Measure Jev's routing accuracy and calibrate confidence against labeled tasks using the live API.
2. Add a durable project-wide budget, JSONL log rotation, and a report comparing baseline predictions with observed outcomes.
3. Exercise failover with live providers and long stalled sessions. Add a cooldown for unhealthy models and extend coverage to more versions, operating systems, and merge conflicts.
