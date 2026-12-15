# How a task gets its model

## From planning to spawn

1. **Assess the work.** When the lead calls `team_tasks_add`, it gets an initial assessment for the first `maxAgents` tasks. Remaining tasks are assessed on demand or at spawn. The lead receives routing instructions through `session.hook("context")` and can request a new assessment with `jev_route_task` and `trigger: "phase"` when requirements change.
2. **Check admission.** A `tool.transform` wrapper on the `team_spawn` executor checks `EnsembleRpc.teamContext` and the agent limit before consulting Jev, including for calls from Code Mode. It prevents concurrent admissions from the same lead. `parallel` is advice about splitting work; `maxAgents` is an enforced limit. The wrapper uses Ensemble's public interface, not its storage.
3. **Ask Jev about the task.** The router derives a compact set of features locally and sends independent questions about tier, complexity, planning, isolation, parallel work, and review in one batch. Jev never chooses a model ID. The parser checks each answer's type, known categories, score ranges, and probabilities. The confidence value comes from the provider. Only transport errors, HTTP `429`, and `5xx` responses qualify for a retry, within the original deadline. Identical assessments in the same session and stage share a promise with a 60-second TTL, including failures.
4. **Select a permitted model.** Candidates must appear in both the configured tier lists and the catalog from `ctx.model.list().data`. The router tries the chosen tier in list order, then lower tiers, then higher ones up to the budget cap. In round-robin mode, each lead session has a cursor per tier. Only an accepted router-selected spawn advances it. An explicit model must pass the same checks and is never rotated. With review enabled, a recognized high-risk change gets at least a `deep` review.
5. **Start the teammate.** The wrapper rechecks the catalog, registers the pending assignment, checks for cancellation, and passes `model`, `worktree`, and `plan_approval` to Ensemble's executor. If the catalog changed, it can replace a router-selected model before spawn. If the user selected the model, it reports an error instead.

## While the teammate runs

The child session's routing metadata contains derived task features rather than raw task text. Model assignments live separately in OpenCode plugin storage so the lead and child worktree instances can share them without competing with lifecycle metadata writes.

For eligible HTTP errors (`404`, `408`, `410`, `429`, `5xx`), the retry hook can switch a router-selected child to an untried model in the same tier. Transport errors and timeouts qualify only before a provider response. The hook retries generation in the existing session; it does not replay `team_spawn`.

If the host selects a different model before a later prompt, the router relinquishes control, including for a return to the original model. One exception is a queued Ensemble `team_message` delivery: Ensemble reapplies its stored model before queuing the message. The router records a receipt per send, keyed by a digest of the receiver, expected prompt and model. The receiving hook checks the generation and restores the managed fallback or a newer explicit selection before generation. Without a matching receipt, the host selection wins; the SDK does not identify the caller of `switchModel`.

The native send returns before its model switch and queued prompt finish. A receipt therefore survives the sender's return and plugin reload. Admission consumes it; a rejected or suppressed send removes it. Correlation expires after five minutes. Expired and legacy undated receipts are pruned on startup and during message traffic; an inactive storage directory can retain them until the next run. If storage is unavailable or the delivery arrives after expiry, the native message still runs, but the router cannot attribute the switch and defers to the host model.

The sender bookmarks the last `model-switched` entry in the recipient's OpenCode context. When a matching delivery arrives, the receiver can see which model the native switch displaced. For example, if the picker selected C after dispatch and Ensemble then reapplied A, admission restores C rather than an older router choice. An unchanged bookmark means no new transition was recorded. This is correlation, not caller identification: the SDK cannot distinguish identical switches interleaved by different callers, and missing history cannot establish a displaced manual choice.

If several native switches land before their prompts, the receiver traces the contiguous model transitions backwards. It skips a displaced selection only when another outstanding send to this generation covers that transition, using each receipt at most once. This keeps two late deliveries from being mistaken for a manual change.

An explicit `team_message.model` changes who controls the model: the wrapper first asks Ensemble to update the model, releases the router's assignment, then delivers any nonempty message. A subsequent approval or delivery error does not undo the model change. Each in-progress change marker has an owner and expires. Pending assignments, active state, and release records carry a generation ID so delayed writes and retries can recognize a release. A new teammate with the same name gets a new generation ID.

For tactical advice, the router compares errors using local hashes of the tool and arguments without sending those arguments to Jev. Advice applies to the next step; error signatures and a cooldown suppress repeat advice. Ensemble's watchdog detects a stalled teammate. The router recognizes the notification at prompt admission, so this path depends on Ensemble's message format.

## Completion and review

A successful `team_tasks_complete` or a structured `<status>completed</status>` report to the lead via `team_message` can trigger a review recommendation. The outbox delivers the review level to the lead's context under a task-specific key. Completion is the worker's report, not proof that tests passed. Ensemble still executes `team_results`, `team_shutdown`, and `team_merge`.

## Repository map

```text
src/
  index.ts                 V2 entrypoint, model catalog, and four public tools
  config.ts                Zod schema, defaults, and configuration merging
  jev/client.ts            OpenRouter transport, response schemas, deadlines, retries
  routing/policy.ts        Local task features, questions, and review floors
  routing/model.ts         Allowed models, tier order, rotation, and tier cap
  routing/strategic.ts     Budget, assessment cache, and routing decisions
  routing/tactical.ts      Leases, error signatures, cooldowns, and escalation
  ensemble.ts              Spawn admission, outcome audit, and checkout binding
  lifecycle.ts             Tasks, errors, stage boundaries, and review selection
  runtime.ts               Catalog and runtime failover; state shared across worktrees
  review-outbox.ts         Review delivery queue in plugin storage; replay on reload
  telemetry.ts             JSONL audit, recent records, and counters
tests/
  router.test.ts           Client, policy, configuration, rotation, races, and audit
  runtime.test.ts          Failover, worktree storage, model variants, and retry limits
  live/run.ts              End-to-end tests with an isolated OpenCode CLI
  live/probe/index.ts      Code Mode argument mutation probe
  live/decisions/index.ts  Injected test transport
  live/broken-worktree/    Worktree failure fixture
  live/openrouter.ts       Manual live API smoke test
examples/                  opencode.json and ensemble-jev.json
docs/                      Operator guide, architecture, and compatibility evidence
.github/workflows/ci.yml   Type checks, unit tests, real-host tests, and packaging
```

The package exports `src/index.ts` directly as its server entrypoint. The runtime does not depend on Bun APIs. JSON configuration cannot select the test transport. Routing policy does not parse free-form Jev explanations; the code supplies the reasons written to the audit log.
