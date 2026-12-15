import type { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { z } from "zod"
import { tiers } from "./config"
import type { Router, RoutingDecision } from "./routing/strategic"

const ref = z.object({
  providerID: z.string(),
  id: z.string(),
  variant: z.string().optional(),
})
const runtimeState = z.strictObject({
  generation: z.string().min(1),
  session: z.string().min(1),
  name: z.string().min(1),
  scope: z.string().min(1),
  tier: z.enum(tiers),
  model: z.string().min(1),
  attempted: z.array(z.string().min(1)).max(64),
  revision: z.number().nonnegative(),
})
type State = z.infer<typeof runtimeState>
type Binding = Pick<State, "session" | "scope" | "name" | "generation">
const identity = z.object(runtimeState.pick({ session: true, scope: true, name: true, generation: true }).shape)
const deliveryFence = identity.extend({ model: z.string() })
const receiptTTL = 5 * 60_000
const receipt = deliveryFence.extend({ afterSwitch: z.string().nullable().optional(), expires: z.number() })
const deliveryText = (sender: string, input: Record<string, unknown>) => {
  const prefix = input.approve ? "[Plan Approved] " : input.reject ? `[Plan Rejected: ${input.reject}] ` : ""
  return `[Team message from ${sender}]: ${prefix}${input.text}`
}
const pendingState = z.strictObject({
  generation: z.string().min(1),
  tier: z.enum(tiers),
  model: z.string().min(1),
  created: z.number().nonnegative(),
  managed: z.boolean().optional(), // absent in existing router-managed bindings
})
const participant = z.object({ scope: z.string(), name: z.string() })
const releaseState = z.strictObject({
  released: z.number().nonnegative(),
  generation: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  session: z.string().min(1).optional(),
})
const changeState = z.strictObject({
  model: z.string().min(1),
  started: z.number().nonnegative(),
})
type Pending = z.infer<typeof pendingState>

const format = (model: z.infer<typeof ref>) =>
  `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
const canonical = (model: string) => model.replace(/#default$/, "")
const sameModel = (a: string, b: string) => canonical(a) === canonical(b)
const includesModel = (models: readonly string[], model: string) =>
  models.some((candidate) => sameModel(candidate, model))
const key = (session: string, name: string) => `${session}\0${name}`
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex").slice(0, 32)

// Explicit model commands originate at the lead. Serialize the entire native
// update, session switch and delivery for a member, not unrelated teammates.
const memberChanges = new Map<string, Promise<void>>()
const wrappedExecutors = new WeakSet<Function>()
async function ordered<T>(key: string, operation: () => Promise<T>) {
  const result = (memberChanges.get(key) ?? Promise.resolve()).then(operation)
  const tail = result.then(() => {}, () => {})
  memberChanges.set(key, tail)
  try { return await result }
  finally { if (memberChanges.get(key) === tail) memberChanges.delete(key) }
}

export function isModelUnavailable(error: {
  type?: string
  message: string
  status?: number
}) {
  if (/abort|cancel/i.test(error.message)) return false
  if (
    error.type === "provider.no-route" ||
    error.type === "provider.transport" ||
    error.type === "provider.timeout"
  )
    return true
  const status = error.status
  if (status === 404 || status === 408 || status === 410 || status === 429)
    return true
  if (status !== undefined && status >= 500) return true
  if (
    status === 400 &&
    /model.*(not found|does not exist|unavailable)|no such model/i.test(
      error.message,
    )
  )
    return true
  if (status !== undefined) return false
  return /timed? ?out|failed to fetch|fetch failed|network|econn(reset|refused)|epipe|etimedout|socket hang up|load failed/i.test(
    error.message,
  )
}

/** Runtime failover for router-selected Ensemble children, never a second spawn. */
export class ModelRuntime {
  private pending = new Map<string, Pending>()
  private sessions = new Map<string, State>()
  private requests = new Map<string, { model: string; responded: boolean }>()
  private nextReceiptSweep = 0

  constructor(
    private ctx: Plugin.Context,
    private r: Router,
  ) {}

  private storageKey(session: string, name: string) {
    return `runtime-v1-${hash(this.ctx.location.project.id)}-${hash(key(session, name))}`
  }

  private stateKey(session: string) {
    return `runtime-state-v1-${hash(this.ctx.location.project.id)}-${hash(session)}`
  }

  private participantKey(session: string) {
    return `runtime-peer-v1-${hash(this.ctx.location.project.id)}-${hash(session)}`
  }

  private memberKey(scope: string, name: string) {
    return `runtime-member-v1-${hash(this.ctx.location.project.id)}-${hash(key(scope, name))}`
  }

  private releaseKey(session: string) {
    return `runtime-release-v1-${hash(this.ctx.location.project.id)}-${hash(session)}`
  }

  private memberReleaseKey(scope: string, name: string) {
    return `runtime-member-release-v1-${hash(this.ctx.location.project.id)}-${hash(key(scope, name))}`
  }

  private changePrefix(scope: string, name: string) {
    return `runtime-change-v1-${hash(this.ctx.location.project.id)}-${hash(key(scope, name))}-`
  }

  private changeKey(scope: string, name: string, owner: string) {
    return `${this.changePrefix(scope, name)}${hash(owner)}`
  }

  async register(session: string, name: string, decision: RoutingDecision) {
    const now = Date.now()
    for (const [k, v] of this.pending)
      if (now - v.created > 300_000) this.pending.delete(k)
    const pending = {
      generation: crypto.randomUUID(),
      tier: decision.tier,
      model: decision.model,
      created: now,
      managed: decision.source !== "user",
    }
    this.pending.set(key(session, name), pending)
    if (this.pending.size > 512)
      this.pending.delete(this.pending.keys().next().value!)
    try {
      // Worktrees run separate plugin instances; storage carries only policy data.
      await this.ctx.storage.set(this.storageKey(session, name), pending)
    } catch {
      // Same-location operation can still use the in-memory pending binding.
    }
  }

  async cancel(session: string, name: string) {
    this.pending.delete(key(session, name))
    try {
      await this.ctx.storage.remove(this.storageKey(session, name))
    } catch {
      /* Expiry guards a stale persisted binding. */
    }
  }

  snapshot(session: string) {
    const state = this.sessions.get(session)
    return state ? { ...state, attempted: [...state.attempted] } : undefined
  }

  private async take(child: string, parent: string, name: string) {
    const k = key(parent, name)
    let pending = this.pending.get(k)
    if (!pending) {
      try {
        const parsed = pendingState.safeParse(
          await this.ctx.storage.get(this.storageKey(parent, name)),
        )
        if (parsed.success) pending = parsed.data
      } catch {
        /* A storage outage only disables cross-location runtime failover. */
      }
    }
    if (!pending || Date.now() - pending.created > 300_000) {
      await this.cancel(parent, name)
      return
    }
    // Sender identity outlives model management. Explicit-model teammates
    // also send native messages that reapply the recipient's spawn model.
    await this.ctx.storage.set(this.participantKey(child), {
      scope: parent, name,
    }).catch(() => {})
    const binding = { scope: parent, name, session: child, generation: pending.generation }
    const early = await this.releaseFor(binding)
    if (pending.managed === false || early) {
      await this.ctx.storage.set(this.memberKey(parent, name), {
        ...binding, model: early?.model ?? pending.model,
      }).catch(() => {})
      await this.cancel(parent, name)
      const release = await this.releaseFor(binding)
      if (release) await this.applyRelease(binding, release)
      return
    }
    const state: State = {
      generation: pending.generation,
      session: child,
      name,
      scope: parent,
      tier: pending.tier,
      model: pending.model,
      attempted: [pending.model],
      revision: pending.created,
    }
    this.sessions.set(child, state)
    if (this.sessions.size > 512)
      this.sessions.delete(this.sessions.keys().next().value!)
    // Publish the child binding before retiring the pending binding. The lead
    // can release this generation from another worktree throughout the handoff.
    if (await this.persist(child, state)) await this.cancel(parent, name)
    else this.pending.delete(k) // Leave the durable pending identity until expiry.
    const release = await this.releaseFor(state)
    if (release) await this.applyRelease(state, release)
  }

  private async switchModel(session: string, model: string) {
    const hash = model.indexOf("#")
    const base = hash < 0 ? model : model.slice(0, hash)
    const slash = base.indexOf("/")
    if (slash <= 0 || slash >= base.length - 1)
      throw new Error("Invalid managed model reference")
    await this.ctx.session.switchModel({
      sessionID: session,
      model: {
        providerID: base.slice(0, slash),
        id: base.slice(slash + 1),
        ...(hash >= 0 ? { variant: model.slice(hash + 1) } : {}),
      },
    })
  }

  private async switchManaged(state: State, model: string, verifyHost = false) {
    const priorRelease = await this.releaseFor(state)
    if (priorRelease !== undefined) {
      if (priorRelease) await this.applyRelease(state, priorRelease)
      return false
    }
    if (verifyHost && !(await this.hostStillManaged(state))) return false
    state.revision = Math.max(Date.now(), state.revision + 1)
    await this.switchModel(state.session, model)
    const release = await this.releaseFor(state)
    if (release !== undefined) {
      if (release) await this.applyRelease(state, release)
      return false
    }
    return true
  }

  private async hostStillManaged(state: State) {
    const info = await this.ctx.session.get({ sessionID: state.session })
    const selected = ref.safeParse(info.model)
    if (!selected.success) return false
    if (sameModel(format(selected.data), state.model)) return true
    await this.clear(state)
    return false
  }

  private async applyRelease(
    state: Binding,
    release: z.infer<typeof releaseState>,
  ) {
    this.sessions.delete(state.session)
    this.requests.delete(state.session)
    // A retry is only a reader of explicit choices. Never write an old choice
    // back as a release; a newer team_message may finish during switchModel.
    while (release.model) {
      await this.switchModel(state.session, release.model)
      const current = await this.releaseFor(state)
      if (!current || current.model === release.model) break
      release = current
    }
  }

  private async persist(session: string, state: State) {
    try {
      const snapshot = { ...state, attempted: [...state.attempted] }
      if (state.attempted.length === 1) {
        await Promise.all([
          this.ctx.storage.set(this.stateKey(session), snapshot),
          this.ctx.storage.set(this.memberKey(state.scope, state.name), snapshot),
        ])
      } else {
        // Storage has no compare-and-swap. Never overwrite another revision,
        // even when different worktree instances complete writes out of order.
        await this.ctx.storage.set(
          `${this.stateKey(session)}-rev-${state.revision}-${hash(state.model)}`, snapshot)
      }
      return true
    } catch {
      // The in-memory binding remains authoritative for this plugin instance.
      return false
    }
  }

  private async readState(session: string) {
    try {
      const parsed = runtimeState.safeParse(
        await this.ctx.storage.get(this.stateKey(session)),
      )
      // Revisions are self-contained and scoped to the child session ID.
      // The first binding write may have failed before storage recovered.
      let latest = parsed.data
      const consider = (candidate?: State) => {
        if (candidate?.session !== session) return
        if (!latest || (latest.generation === candidate.generation &&
            (candidate.revision > latest.revision ||
             (candidate.revision === latest.revision &&
              candidate.attempted.length > latest.attempted.length)))) latest = candidate
      }
      let after: string | undefined
      do {
        const page = await this.ctx.storage.scan({
          prefix: `${this.stateKey(session)}-rev-`, after, limit: 100,
        })
        for (const entry of page.entries) consider(runtimeState.safeParse(entry.value).data)
        after = page.next
      } while (after)
      consider(this.sessions.get(session))
      if (latest) {
        const state: State = {
          ...latest,
          attempted: latest.attempted.includes(latest.model)
            ? [...latest.attempted]
            : [...latest.attempted, latest.model],
        }
        this.sessions.set(session, state)
        return state
      }
    } catch {
      // Fall back to this instance's in-memory binding.
    }
    return this.sessions.get(session)
  }

  private async releaseFor(state: Binding) {
    const reads = await Promise.allSettled([
      this.ctx.storage.get(this.memberReleaseKey(state.scope, state.name)),
      this.ctx.storage.get(this.releaseKey(state.session)),
    ])
    let latest: z.infer<typeof releaseState> | undefined
    for (const read of reads) {
      if (read.status !== "fulfilled") continue
      const release = releaseState.safeParse(read.value).data
      if (release?.generation === state.generation &&
          (!latest || release.released > latest.released)) latest = release
    }
    // undefined: both reads rule out release. null: authority is unknown.
    return latest ?? (reads.some(r => r.status === "rejected") ? null : undefined)
  }

  private async changing(scope: string, name: string) {
    try {
      const page = await this.ctx.storage.scan({
        prefix: this.changePrefix(scope, name),
        limit: 100,
      })
      let active = false
      for (const entry of page.entries) {
        const marker = changeState.safeParse(entry.value)
        if (marker.success && Date.now() - marker.data.started <= 300_000) {
          active = true
          continue
        }
        await this.ctx.storage.remove(entry.key).catch(() => {})
      }
      return active
    } catch {
      return false
    }
  }

  private async clear(state: State, model?: string) {
    const { session, scope, name, generation } = state
    const release = {
      released: Date.now(), generation, session, ...(model ? { model } : {}),
    }
    this.sessions.delete(session)
    this.requests.delete(session)
    // An explicit command must report a failed commit. Observing the host's
    // selection is different: local teardown must finish and the native
    // prompt must be admitted even when a release index is unavailable.
    await this.publishRelease(scope, name, release).catch(error => {
      if (model !== undefined) throw error
    })
    await Promise.allSettled([
      this.ctx.storage.remove(this.stateKey(session)),
      // Releasing failover does not retire the teammate. Keep the address
      // so subsequent commands do not depend on either release index.
      this.ctx.storage.set(this.memberKey(scope, name), { ...identity.parse(state), model: model ?? state.attempted[0] }),
    ])
  }

  private async publishRelease(scope: string, name: string, release: z.infer<typeof releaseState>) {
    const keys = [this.memberReleaseKey(scope, name)]
    if (release.session) keys.push(this.releaseKey(release.session))
    // Both indexes must survive handoff and name reuse. Attempt independently
    // and repair a transient failure before acknowledging the explicit change.
    const writes = await Promise.allSettled(keys.map(async k => {
      try { await this.ctx.storage.set(k, release) }
      catch { await this.ctx.storage.set(k, release) }
    }))
    const failure = writes.find(write => write.status === "rejected")
    if (failure) throw failure.reason
  }

  private async releaseMember(scope: string, name: string, model: string) {
    let assigned: State | undefined
    let unmanaged: Binding | undefined
    let generation = this.pending.get(key(scope, name))?.generation
    let previous: z.infer<typeof releaseState> | undefined
    try {
      // Read in handoff order: if pending is gone, take() has already
      // published the member binding.
      const pending = await this.ctx.storage.get(this.storageKey(scope, name))
      generation = pendingState.safeParse(pending).data?.generation ?? generation
      const member = await this.ctx.storage.get(this.memberKey(scope, name))
      assigned = runtimeState.safeParse(member).data
      if (!assigned) unmanaged = identity.safeParse(member).data
      const release = await this.ctx.storage.get(this.memberReleaseKey(scope, name))
      previous = releaseState.safeParse(release).data
    } catch {
      /* The bounded in-memory index below remains available. */
    }
    if (!assigned)
      for (const state of this.sessions.values())
        if (state.scope === scope && state.name === name) {
          assigned = state
          break
        }
    if (assigned && (!generation || assigned.generation === generation)) {
      await this.clear(assigned, model)
      await this.cancel(scope, name)
      return identity.parse(assigned)
    }
    if (unmanaged && (!generation || unmanaged.generation === generation)) {
      await this.publishRelease(scope, name, {
        released: Date.now(), generation: unmanaged.generation, session: unmanaged.session, model,
      })
      await this.cancel(scope, name)
      return unmanaged
    }
    // A second explicit change still belongs to the released generation,
    // even though clear() removed its managed-state records.
    let session =
      !generation || generation === previous?.generation
        ? previous?.session
        : undefined
    generation ??= previous?.generation
    if (generation) await this.publishRelease(scope, name, {
      released: Date.now(), generation, model, ...(session ? { session } : {}),
    })
    if (generation && !session) {
      // The spawn can already have returned while its initial prompt has not
      // yet run. Leave pending for take(); if it bound during our write,
      // complete the other half of the handoff here.
      const bound = identity.safeParse(await this.ctx.storage.get(this.memberKey(scope, name))).data
      if (!bound || bound.generation !== generation) return
      session = bound.session
      await this.publishRelease(scope, name, { released: Date.now(), generation, session, model })
    }
    await this.cancel(scope, name)
    if (session && generation) return { scope, name, session, generation }
  }

  private async sessionState(session: string) {
    const state = await this.readState(session)
    if (!state) return
    const release = await this.releaseFor(state)
    if (release === null) return
    if (release) {
      this.sessions.delete(session)
      this.requests.delete(session)
      return
    }
    // A model update is executing in Ensemble. Do not fight its switch; a
    // rejected update removes this marker and leaves management unchanged.
    if (await this.changing(state.scope, state.name)) return
    return state
  }

  // Ensemble queues delivery after reapplying the member's spawn model. The
  // prompt API exposes no caller ID. Correlate that queue entry to the native
  // tool call; a model ID or a prompt prefix on its own is not provenance.
  private async messageTarget(sender: string, name: string) {
    const peer = participant.safeParse(await this.ctx.storage.get(this.participantKey(sender))).data
    const scope = peer?.scope ?? sender
    const [member, release] = await Promise.all([
      this.ctx.storage.get(this.memberKey(scope, name)),
      this.ctx.storage.get(this.memberReleaseKey(scope, name)),
    ])
    const binding = identity.safeParse(member).data
    const explicit = releaseState.safeParse(release).data
    const from = peer?.name ?? "lead"
    const session = explicit?.session ?? binding?.session
    if (explicit?.model && session && explicit.generation &&
        (!binding || explicit.generation === binding.generation))
      return { from, target: { scope, name, model: explicit.model, session, generation: explicit.generation } }
    const managed = runtimeState.safeParse(member).data
    if (managed && binding) return { from, target: { ...binding, model: managed.attempted[0] } }
    const unmanaged = deliveryFence.safeParse(member).data
    if (unmanaged) return { from, target: unmanaged }
  }

  private modelReceipts(session: string, model: string) {
    return `runtime-delivery-v1-${hash(key(session, canonical(model)))}-`
  }

  private fencePrefix(session: string, text: string, model: string) {
    return this.modelReceipts(session, model) + hash(key(session, text)) + "-"
  }

  private async selections(sessionID: string) {
    const history = await this.ctx.session.context({ sessionID })
    return history.filter(message => message.type === "model-switched")
  }

  private async pruneReceipts() {
    const now = Date.now()
    if (now < this.nextReceiptSweep) return
    this.nextReceiptSweep = now + receiptTTL
    // Also retire v1 records created before receipts had an expiry. Only
    // this plugin's native-delivery namespace is scanned.
    let after: string | undefined
    do {
      const page = await this.ctx.storage.scan({ prefix: "runtime-delivery-v1-", after, limit: 100 })
      await Promise.all(page.entries.map(async entry => {
        const parsed = receipt.safeParse(entry.value)
        if (!parsed.success || parsed.data.expires <= now) await this.ctx.storage.remove(entry.key)
      }))
      after = page.next
    } while (after)
  }

  private async forwardDelivery<T>(binding: z.infer<typeof deliveryFence>, text: string, dispatch: () => Promise<T>) {
    const fence = this.fencePrefix(binding.session, text, binding.model) + crypto.randomUUID()
    // A native no-op leaves no transition. Bookmark the last selection so an
    // older picker event cannot be mistaken for this delivery's switch.
    await this.pruneReceipts().catch(() => {})
    const afterSwitch = await this.selections(binding.session).then(history => history.at(-1)?.id ?? null, () => undefined)
    try { await this.ctx.storage.set(fence, { ...binding, expires: Date.now() + receiptTTL, ...(afterSwitch !== undefined ? { afterSwitch } : {}) }) }
    catch { return dispatch() } // Optional correlation must not suppress the native send.
    try {
      const result = await dispatch()
      // Ensemble 0.21.5 queues no native switch for stored/declined messages.
      if (z.object({ content: z.string() }).safeParse(result).data?.content !== `Message sent to ${binding.name}.`)
        await this.ctx.storage.remove(fence).catch(() => {})
      return result
    } catch (error) {
      await this.ctx.storage.remove(fence).catch(() => {})
      throw error
    }
  }

  // Ensemble's executor acknowledges a send before its native switchModel
  // finishes. Its next operation is the queued prompt. Reconcile *there*,
  // across instances, rather than treating the executor's return as a fence.
  private async pendingReceipt(prefix: string, accepts = (_key: string, _value: z.infer<typeof receipt>) => true) {
    let after: string | undefined
    do {
      const page = await this.ctx.storage.scan({ prefix, after, limit: 16 })
      for (const entry of page.entries) {
        const binding = receipt.safeParse(entry.value).data
        if (binding && binding.expires > Date.now()) {
          if (accepts(entry.key, binding)) return {key: entry.key, binding}
        } else await this.ctx.storage.remove(entry.key).catch(() => {})
      }
      after = page.next
    } while (after)
  }

  // Two detached native switches can both land before the first prompt. In
  // C -> A -> B, "previous: A" is not a picker choice if an outstanding A
  // send covers that transition. Trace back one transition per distinct send;
  // never infer provenance just because a model appeared earlier in history.
  private async displacedSelection(binding: Binding, history: Awaited<ReturnType<ModelRuntime["selections"]>>,
    expected: string | undefined, released: number) {
    const previous = history.at(-1)?.previous
    if (!previous) return
    let displaced = format(previous)
    const used = new Set<string>()
    const positions = new Map(history.map((m, i) => [m.id, i]))
    for (let i = history.length - 2; i >= 0 && (!expected || !sameModel(displaced, expected)); i--) {
      const step = history[i]
      if (!step.previous || step.time.created < released || !sameModel(format(step.model), displaced)) break
      const send = await this.pendingReceipt(this.modelReceipts(binding.session, displaced), (key, r) =>
        !used.has(key) && r.generation === binding.generation && r.session === binding.session &&
        (r.afterSwitch === null || (r.afterSwitch !== undefined && (positions.get(r.afterSwitch) ?? Infinity) < i)),
      ).catch(() => undefined)
      if (!send) break
      used.add(send.key)
      displaced = format(step.previous)
    }
    return displaced
  }

  private async reconcileDelivery(session: string, text: string, model: string) {
    let entry = await this.pendingReceipt(this.fencePrefix(session, text, model)).catch(() => undefined)
    if (!entry) {
      // An in-flight send can survive reloading a version without the model index.
      const legacy = `runtime-delivery-v1-${hash(key(session, JSON.stringify([text, canonical(model)])))}-`
      entry = await this.pendingReceipt(legacy).catch(() => undefined)
    }
    if (!entry) return
    const { binding } = entry
    if (binding.session !== session || !sameModel(binding.model, model)) return
    const history = binding.afterSwitch === undefined ? [] : await this.selections(session).catch(() => [])
    const last = history.at(-1)
    const release = await this.releaseFor(binding)
    if (release === null) return
    await this.ctx.storage.remove(entry.key).catch(() => {})
    if (last && last.id === binding.afterSwitch && sameModel(format(last.model), model)) return
    // The operator may have selected a third model before the detached switch,
    // or picked another one while the admission hook was reading history.
    const stillSelected = async () => {
      const live = ref.safeParse((await this.ctx.session.get({ sessionID: session })).model)
      return live.success && sameModel(format(live.data), model)
    }
    if (last?.previous && sameModel(format(last.model), model) &&
        (!release || last.time.created >= release.released)) {
      if (!release && await this.changing(binding.scope, binding.name)) return
      const state = release ? undefined : await this.sessionState(session)
      const expected = release?.model ?? state?.model
      const displaced = await this.displacedSelection(binding, history, expected, release?.released ?? 0)
      if (displaced && (!state || state.generation === binding.generation) &&
          (!expected || !sameModel(displaced, expected))) {
        if (!(await stillSelected())) return
        if (state) await this.clear(state)
        if (!(await stillSelected())) return
        await this.switchModel(session, displaced)
        return
      }
    }
    if (!(await stillSelected())) return
    if (release?.model && !sameModel(release.model, model)) await this.applyRelease(binding, release)
    return binding.generation
  }

  async setup() {
    await this.pruneReceipts().catch(() => {})
    await this.ctx.tool.transform((editor) =>
      editor.update("team_message", (def) => {
        const execute = def.execute
        if (wrappedExecutors.has(execute)) return
        def.execute = async (input, context) => {
          const parsed = z
            .object({
              to: z.string(),
              model: z.string(),
              text: z.string().optional(),
            })
            .safeParse(input)
          if (!parsed.success) {
            if (input.model === undefined && typeof input.text === "string" && typeof input.to === "string" && input.to !== "lead") {
              const dest = await this.messageTarget(context.sessionID, input.to).catch(() => undefined)
              if (dest) return this.forwardDelivery(dest.target, deliveryText(dest.from, input), () => execute(input, context))
            }
            return execute(input, context)
          }
          return ordered(this.memberKey(context.sessionID, parsed.data.to), async () => {
            const owner = crypto.randomUUID()
            const settle = async () => {
              const binding = await this.releaseMember(
                context.sessionID,
                parsed.data.to,
                parsed.data.model,
              )
              if (binding) await this.switchModel(binding.session, parsed.data.model)
              return binding
            }
            await this.ctx.storage.set(
              this.changeKey(context.sessionID, parsed.data.to, owner),
              { model: parsed.data.model, started: Date.now() },
            )
            try {
              if (!parsed.data.text) {
                const result = await execute(input, context)
                await settle()
                return result
              }
              // Ensemble updates the member model before delivering/validating the
              // message. Separate those phases so a later message error cannot
              // leave the router managing a model the lead explicitly replaced.
              await execute(
                {
                  ...input,
                  text: undefined,
                  approve: undefined,
                  reject: undefined,
                  force: undefined,
                },
                context,
              )
              const binding = await settle()
              const message = { ...input, model: undefined }
              if (!binding) return await execute(message, context)
              return await this.forwardDelivery({ ...binding, model: parsed.data.model },
                deliveryText("lead", input), () => execute(message, context))
            } finally {
              try {
                await this.ctx.storage.remove(
                  this.changeKey(context.sessionID, parsed.data.to, owner),
                )
              } catch {
                /* A stale change marker only conservatively disables management. */
              }
            }
          })
        }
        wrappedExecutors.add(def.execute)
      }),
    )
    await this.ctx.session.hook("prompt", async (e) => {
      const info = await this.ctx.session.get({ sessionID: e.sessionID })
      let current = ref.safeParse(info.model)
      let deliveryGeneration: string | undefined
      if (current.success && e.delivery === "queue" && e.prompt.text.startsWith("[Team message from ")) {
        deliveryGeneration = await this.reconcileDelivery(e.sessionID, e.prompt.text, format(current.data))
        current = ref.safeParse((await this.ctx.session.get({sessionID: e.sessionID})).model)
      }
      let state = await this.sessionState(e.sessionID)
      if (!state && info.parentID) {
        const match = /^You are "([^"]+)"[\s\S]*\nYour task:\n/.exec(
          e.prompt.text,
        )
        if (match) {
          await this.take(e.sessionID, info.parentID, match[1])
          state = await this.sessionState(e.sessionID)
        }
      }
      if (!state) return
      const delivery = deliveryGeneration === state.generation
      if (
        current.success &&
        !sameModel(format(current.data), state.model) &&
        !(delivery && sameModel(format(current.data), state.attempted[0]))
      ) {
        // The host does not identify who switched it. Respect its selection
        // even when it happens to be the original pre-failover model.
        await this.clear(state)
        return
      }
      if (
        (!current.success || !sameModel(format(current.data), state.model)) &&
        !(await this.switchManaged(state, state.model))
      )
        return
      let available: readonly string[]
      try {
        available = await this.r.available()
      } catch {
        await this.r.audit.record({
          session_id: e.sessionID,
          trigger: "prompt",
          decision_type: "model-fallback",
          decision: state.tier,
          selected_model: state.model,
          baseline: state.tier,
          fallback_used: false,
          outcome: "catalog-unavailable",
          latency_ms: 0,
        })
        return
      }
      if (includesModel(available, state.model)) return
      let next
      try {
        next = this.r.models.select(available, state.tier, {
          scope: state.scope,
          exclude: state.attempted,
          sameTier: true,
        })
      } catch {
        return // No alternate: retain the native model-resolution error.
      }
      const previousModel = state.model
      // Catalog lookup can outlive a picker change, just as on the retry path.
      if (!(await this.switchManaged(state, next.model, true))) return
      state.model = next.model
      state.attempted.push(next.model)
      await this.persist(e.sessionID, state)
      await this.r.audit.record({
        session_id: e.sessionID,
        trigger: "prompt",
        decision_type: "model-fallback",
        decision: next.tier,
        selected_model: next.model,
        previous_model: previousModel,
        baseline: state.tier,
        fallback_used: true,
        outcome: "catalog-model-unavailable",
        latency_ms: 0,
      })
    })
    await this.ctx.session.hook("http.request", async (e) => {
      if (e.kind === "primary" && this.sessions.has(e.sessionID))
        this.requests.set(e.sessionID, {
          model: format(e.model),
          responded: false,
        })
      if (this.requests.size > 512)
        this.requests.delete(this.requests.keys().next().value!)
    })
    await this.ctx.session.hook("http.response", async (e) => {
      const request = this.requests.get(e.sessionID)
      if (
        e.kind === "primary" &&
        request &&
        sameModel(request.model, format(e.model))
      )
        request.responded = true
    })
    await this.ctx.session.hook("retry", async (e) => {
      const started = Date.now()
      const state = await this.sessionState(e.sessionID)
      if (!state) return
      const current = format(e.model)
      if (!isModelUnavailable(e.error)) return
      const request = this.requests.get(e.sessionID)
      const beforeResponse =
        request && sameModel(request.model, current) && !request.responded
      if (e.error.status === undefined && !beforeResponse) return
      // e.model belongs to the failed request, not necessarily the live
      // session. The operator may have switched models while it was running.
      if (!(await this.hostStillManaged(state))) {
        e.decision = { retry: false }
        return
      }
      if (!sameModel(current, state.model)) {
        if (!sameModel(current, state.attempted[0])) {
          await this.clear(state)
          return
        }
        if (!(await this.switchManaged(state, state.model, true))) {
          e.decision = { retry: false }
          return
        }
        e.decision = { retry: true, delay: 0 }
        return
      }
      let available: readonly string[]
      try {
        available = await this.r.available()
      } catch {
        await this.r.audit.record({
          session_id: e.sessionID,
          trigger: "runtime",
          decision_type: "model-fallback",
          decision: state.tier,
          selected_model: state.model,
          baseline: state.tier,
          fallback_used: false,
          outcome: "catalog-unavailable",
          latency_ms: Date.now() - started,
        })
        return
      }
      let next
      try {
        next = this.r.models.select(available, state.tier, {
          scope: state.scope,
          exclude: state.attempted,
          sameTier: true,
        })
      } catch {
        e.decision = { retry: false }
        await this.r.audit.record({
          session_id: e.sessionID,
          trigger: "runtime",
          decision_type: "model-fallback",
          decision: state.tier,
          selected_model: state.model,
          baseline: state.tier,
          fallback_used: true,
          outcome: "model-fallback-exhausted",
          latency_ms: Date.now() - started,
        })
        return
      }
      const previousModel = state.model
      let switched: boolean
      try {
        switched = await this.switchManaged(state, next.model, true)
      } catch {
        e.decision = { retry: false }
        await this.r.audit.record({
          session_id: e.sessionID,
          trigger: "runtime",
          decision_type: "model-fallback",
          decision: state.tier,
          selected_model: state.model,
          previous_model: previousModel,
          baseline: state.tier,
          fallback_used: true,
          outcome: "model-switch-failed",
          latency_ms: Date.now() - started,
        })
        return
      }
      if (!switched) {
        e.decision = { retry: false }
        return
      }
      state.model = next.model
      state.attempted.push(next.model)
      await this.persist(e.sessionID, state)
      await this.r.audit.record({
        session_id: e.sessionID,
        trigger: "runtime",
        decision_type: "model-fallback",
        decision: next.tier,
        selected_model: next.model,
        previous_model: previousModel,
        baseline: state.tier,
        fallback_used: true,
        outcome: "runtime-model-unavailable",
        latency_ms: Date.now() - started,
      })
      const finalRelease = await this.releaseFor(state)
      if (finalRelease !== undefined) {
        if (finalRelease) await this.applyRelease(state, finalRelease)
        e.decision = { retry: false }
        return
      }
      const retryAfter = e.error.retryAfterMs ?? 0
      e.decision = {
        retry: true,
        delay: Number.isFinite(retryAfter) ? Math.max(0, retryAfter) : 0,
      }
    })
  }
}
