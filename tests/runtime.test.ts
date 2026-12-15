import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { config } from "../src/config"
import { ModelPool } from "../src/routing/model"
import type { Router, RoutingDecision } from "../src/routing/strategic"
import { isModelUnavailable, ModelRuntime } from "../src/runtime"
import type { Entry } from "../src/telemetry"

const model = (id: string) => {
  const [providerID, modelID] = id.split("/")
  return { providerID, id: modelID }
}
const decision = (source: RoutingDecision["source"] = "fallback") => ({
  trigger: "spawn",
  tier: "fast" as const,
  model: "p/a",
  source,
  parallel: false,
  worktree: false,
  reviewLevel: "none" as const,
  planning: false,
  reason: "test",
})
function fixture() {
  const c = config({ models: { fast: ["p/a", "p/b"], strong: ["p/c"] } })
  const rows: Entry[] = []
  let available = ["p/a", "p/b", "p/c"]
  const r = {
    models: new ModelPool(c),
    available: async () => available,
    audit: {
      record: async (row: Entry) => {
        rows.push(row)
      },
    },
  }
  const hooks = new Map<string, (event: any) => Promise<void>>()
  const info: any = {
    parentID: "lead",
    model: model("p/a"),
    metadata: {},
  }
  const switches: string[] = []
  const store = new Map<string, unknown>()
  let memberStatus = "busy"
  const teamMessage: any = {
    execute: async ({ model, to, text }: { model?: string; to?: string; text?: string }) => {
      if (model && !model.includes("/")) throw new Error("invalid model")
      if (model && memberStatus === "shutdown")
        throw new Error("member shutdown")
      if (text) return { content: `Message sent to ${to}.` }
    },
  }
  const ctx = {
    location: { project: { id: "project" } },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => store.set(key, value),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
      }),
    },
    tool: {
      transform: (fn: Function) =>
        fn({
          update: (_name: string, edit: Function) => edit(teamMessage),
        }),
    },
    session: {
      hook: async (name: string, cb: (event: any) => Promise<void>) =>
        hooks.set(name, cb),
      get: async () => info,
      switchModel: async ({
        model,
      }: {
        model: { providerID: string; id: string }
      }) => {
        const id = `${model.providerID}/${model.id}`
        switches.push(id)
        info.model = model
      },
      update: async ({ metadata }: { metadata: unknown }) => {
        info.metadata = metadata
      },
    },
  }
  const runtime = new ModelRuntime(
    ctx as unknown as Plugin.Context,
    r as unknown as Router,
  )
  return {
    runtime,
    hooks,
    info,
    switches,
    rows,
    ctx,
    r,
    store,
    teamMessage,
    setMemberStatus: (status: string) => (memberStatus = status),
    setAvailable: (models: string[]) => (available = models),
  }
}

test("runtime failover tries each router-selected model once and respects a host model change", async () => {
  const { runtime, hooks, info, switches, rows, teamMessage } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  const prompt = (text = "continue") =>
    hooks.get("prompt")!({ sessionID: "child", prompt: { text } })
  await prompt('You are "worker"\nYour task:\nDocumentation')
  expect(runtime.snapshot("child")).toMatchObject({
    scope: "lead",
    tier: "fast",
    model: "p/a",
    attempted: ["p/a"],
  })
  const event: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.internal", message: "unavailable", status: 503 },
    decision: { retry: false },
  }
  await hooks.get("retry")!(event)
  expect(event.decision).toEqual({ retry: true, delay: 0 })
  expect(info.model).toEqual(model("p/b"))
  expect(runtime.snapshot("child")?.attempted).toEqual(["p/a", "p/b"])
  expect(rows.at(-1)).toMatchObject({
    decision_type: "model-fallback",
    selected_model: "p/b",
    previous_model: "p/a",
    outcome: "runtime-model-unavailable",
  })
  await prompt()
  expect(info.model).toEqual(model("p/b"))
  const exhausted: any = {
    sessionID: "child",
    model: model("p/b"),
    error: { type: "provider.rate-limit", message: "limited", status: 429 },
    decision: { retry: true, delay: 100 },
  }
  await hooks.get("retry")!(exhausted)
  expect(exhausted.decision).toEqual({ retry: false })
  expect(info.model).toEqual(model("p/b"))
  expect(rows.at(-1)).toMatchObject({ outcome: "model-fallback-exhausted" })
  expect(switches).toEqual(["p/b"])
  await teamMessage.execute({ to: "worker", text: "continue" }, { sessionID: "lead" })
  const delivery = { sessionID: "child", delivery: "queue", prompt: { text: "[Team message from lead]: continue" } }
  info.model = model("p/a")
  await hooks.get("prompt")!(delivery)
  expect(info.model).toEqual(model("p/b"))
  info.model = model("p/a")
  await hooks.get("prompt")!(delivery) // same text, but no new Ensemble call
  expect(runtime.snapshot("child")).toBeUndefined()
  expect(switches).toEqual(["p/b", "p/b"])
  expect(info.model).toEqual(model("p/a"))
})

test("prompt replaces a catalog-disabled model before model resolution", async () => {
  const { runtime, hooks, info, switches, rows, setAvailable } = fixture()
  setAvailable(["p/b"])
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  expect(info.model).toEqual(model("p/b"))
  expect(runtime.snapshot("child")?.attempted).toEqual(["p/a", "p/b"])
  expect(switches).toEqual(["p/b"])
  expect(rows.at(-1)).toMatchObject({
    trigger: "prompt",
    selected_model: "p/b",
    previous_model: "p/a",
    outcome: "catalog-model-unavailable",
  })
})

test("transport failover is limited to failures before response streaming", async () => {
  const { runtime, hooks, switches } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  const failure = () => ({
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.transport", message: "socket hang up" },
    decision: { retry: false },
  })
  const unobserved: any = failure()
  await hooks.get("retry")!(unobserved)
  expect(unobserved.decision).toEqual({ retry: false })
  await hooks.get("http.request")!({
    sessionID: "child",
    kind: "primary",
    model: model("p/a"),
  })
  const beforeResponse: any = failure()
  await hooks.get("retry")!(beforeResponse)
  expect(beforeResponse.decision).toEqual({ retry: true, delay: 0 })
  expect(switches).toEqual(["p/b"])
  await hooks.get("http.request")!({
    sessionID: "child",
    kind: "primary",
    model: model("p/b"),
  })
  await hooks.get("http.response")!({
    sessionID: "child",
    kind: "primary",
    model: model("p/b"),
  })
  const afterResponse: any = {
    ...failure(),
    model: model("p/b"),
  }
  await hooks.get("retry")!(afterResponse)
  expect(afterResponse.decision).toEqual({ retry: false })
  expect(switches).toEqual(["p/b"])
})

test("a separate worktree plugin instance restores runtime state from storage", async () => {
  const { runtime, hooks, ctx, r, info } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  const worktree = new ModelRuntime(
    ctx as unknown as Plugin.Context,
    r as unknown as Router,
  )
  await worktree.setup()
  const event: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.internal", message: "down", status: 503 },
    decision: { retry: false },
  }
  await hooks.get("retry")!(event)
  expect(event.decision).toEqual({ retry: true, delay: 0 })
  expect(info.model).toEqual(model("p/b"))
  expect(worktree.snapshot("child")?.attempted).toEqual(["p/a", "p/b"])
})

test("OpenCode's implicit default variant does not clear managed state", async () => {
  const { runtime, hooks, info } = fixture()
  info.model = { ...model("p/a"), variant: "default" }
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  expect(runtime.snapshot("child")).toMatchObject({ model: "p/a" })
})

test.each(["p/a", "p/b"])(
  "an explicit team_message change to %s disables runtime management",
  async (target) => {
    const { runtime, hooks, info, switches, rows, teamMessage, ctx, r } =
      fixture()
    await runtime.register("lead", "worker", decision())
    await runtime.setup()
    await hooks.get("prompt")!({
      sessionID: "child",
      prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
    })
    await hooks.get("retry")!({
      sessionID: "child",
      model: model("p/a"),
      error: { type: "provider.internal", message: "down", status: 503 },
      decision: { retry: false },
    })
    expect(info.model).toEqual(model("p/b"))
    expect(rows).toHaveLength(1)
    const managedPrompt = hooks.get("prompt")!
    const worktree = new ModelRuntime(
      ctx as unknown as Plugin.Context,
      r as unknown as Router,
    )
    await worktree.setup()
    await teamMessage.execute(
      { to: "worker", model: target },
      { sessionID: "lead" },
    )
    expect(runtime.snapshot("child")).toBeUndefined()
    info.model = model(target)
    await managedPrompt({
      sessionID: "child",
      prompt: { text: "continue" },
    })
    expect(info.model).toEqual(model(target))
    expect(switches).toEqual(["p/b", target])
    const event: any = {
      sessionID: "child",
      model: model(target),
      error: { type: "provider.internal", message: "down", status: 503 },
      decision: { retry: false },
    }
    await hooks.get("retry")!(event)
    expect(event.decision).toEqual({ retry: false })
    expect(rows).toHaveLength(1)
  },
)

test("catalog fallback at prompt admission respects a picker change during lookup", async () => {
  const x = fixture()
  await x.runtime.setup()
  await x.runtime.register("lead", "worker", decision())
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<string[]>()
  x.r.available = () => { started.resolve(); return finish.promise }
  const admission = x.hooks.get("prompt")!({sessionID:"child", prompt:{text:'You are "worker"\nYour task:\nDocs'}})
  await started.promise
  await x.ctx.session.switchModel({model: model("p/c")})
  finish.resolve(["p/b", "p/c"])
  await admission
  expect(x.switches).toEqual(["p/c"])
  expect(x.runtime.snapshot("child")).toBeUndefined()
})

test.each(["user", "fallback"] as const)("first worktree prompt honors the latest pre-admission choice (%s spawn)", async source => {
  const lead = fixture(), {runtime, hooks, switches, ctx} = fixture()
  ctx.storage = lead.ctx.storage
  await lead.runtime.setup()
  await lead.runtime.register("lead", "worker", decision(source))
  for (const model of ["p/b", "p/c"])
    await lead.teamMessage.execute({to:"worker", model}, {sessionID:"lead"})
  await runtime.setup() // new child instance, no local pending state
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  expect(runtime.snapshot("child")).toBeUndefined()
  const event: any = {
    sessionID: "child",
    model: model("p/c"),
    error: { type: "provider.internal", message: "down", status: 503 },
    decision: { retry: false },
  }
  await hooks.get("retry")!(event)
  expect(event.decision).toEqual({ retry: false })
  expect(switches).toEqual(["p/c"])
})

test("a new registration is not blocked by the previous member's release", async () => {
  const { runtime, hooks, teamMessage } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await teamMessage.execute(
    { to: "worker", model: "p/a" },
    { sessionID: "lead" },
  )
  await runtime.register("lead", "worker", decision())
  await hooks.get("prompt")!({
    sessionID: "replacement",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  expect(runtime.snapshot("replacement")).toMatchObject({
    model: "p/a",
    attempted: ["p/a"],
  })
})

test("a delayed older persist cannot erase a newer release", async () => {
  const { runtime, hooks, teamMessage } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  const stale = { ...runtime.snapshot("child")!, revision: 0 }
  await teamMessage.execute(
    { to: "worker", model: "p/a" },
    { sessionID: "lead" },
  )
  await (runtime as any).persist("child", stale)
  expect(await (runtime as any).sessionState("child")).toBeUndefined()
  expect(runtime.snapshot("child")).toBeUndefined()
})

test("a transient release write does not reactivate failover after restart", async () => {
  const { runtime, hooks, teamMessage, ctx, r, store } = fixture()
  await runtime.setup()
  await runtime.register("lead", "worker", decision())
  await hooks.get("prompt")!({
    sessionID: "child", prompt: {text: 'You are "worker"\nYour task:\nDocs'},
  })
  const set = ctx.storage.set
  let failures = 0
  ctx.storage.set = async (k, v) => {
    if (k.startsWith("runtime-member-release-") && failures++ === 0) throw Error("offline")
    return set(k, v)
  }
  await teamMessage.execute({to: "worker", model: "p/a"}, {sessionID: "lead"})
  expect([...store.keys()].filter(k => k.includes("release-"))).toHaveLength(2)
  const fresh = new ModelRuntime(ctx as any, r as any)
  expect(await (fresh as any).sessionState("child")).toBeUndefined()
})

test.each(["missing", "unreadable"])("a second explicit choice reaches the session with a %s member release", async fault => {
  const first = fixture(), fresh = fixture()
  await first.runtime.setup()
  await first.runtime.register("lead", "worker", decision())
  await first.hooks.get("prompt")!({ sessionID: "child", prompt: {text: 'You are "worker"\nYour task:\nDocs'} })
  await first.teamMessage.execute({to: "worker", model: "p/b"}, {sessionID: "lead"})
  const memberRelease = [...first.store.keys()].find(k => k.startsWith("runtime-member-release-"))!
  expect(memberRelease).toBeDefined()
  fresh.ctx.storage = first.ctx.storage
  const get = fresh.ctx.storage.get
  if (fault === "missing") first.store.delete(memberRelease)
  else fresh.ctx.storage.get = async k => {
    if (k === memberRelease) throw Error("offline")
    return get(k)
  }
  fresh.ctx.session.switchModel = first.ctx.session.switchModel
  await fresh.runtime.setup()
  await fresh.teamMessage.execute({to: "worker", model: "p/c"}, {sessionID: "lead"})
  expect(first.info.model).toEqual(model("p/c"))
})

test("a fresh instance restores the newest revision regardless of write order", async () => {
  const { runtime, hooks, ctx, r } = fixture()
  await runtime.setup()
  await runtime.register("lead", "worker", decision())
  await hooks.get("prompt")!({
    sessionID: "child", prompt: { text: 'You are "worker"\nYour task:\nDocs' },
  })
  const initial = runtime.snapshot("child")!
  const latest = { ...initial, revision: initial.revision + 1,
    model: "p/b", attempted: ["p/a", "p/b"] }
  await (runtime as any).persist("child", latest)
  await (runtime as any).persist("child", initial)
  const fresh = new ModelRuntime(ctx as any, r as any)
  expect(await (fresh as any).readState("child")).toMatchObject(latest)
})

test("a fresh instance restores a successful failover after the first binding write failed", async () => {
  const { runtime, ctx, hooks, r } = fixture()
  const set = ctx.storage.set
  let fault = true
  ctx.storage.set = async (k, v) => {
    if (fault && k.startsWith("runtime-state-")) { fault = false; throw Error("offline") }
    return set(k, v)
  }
  await runtime.setup()
  await runtime.register("lead", "worker", decision())
  await hooks.get("prompt")!({ sessionID: "child", prompt: {text: 'You are "worker"\nYour task:\nDocs'} })
  await hooks.get("retry")!({ sessionID: "child", model: model("p/a"),
    error: { status: 503, message: "down" }, decision: { retry: false } })
  const fresh = new ModelRuntime(ctx as any, r as any)
  expect(await (fresh as any).sessionState("child")).toMatchObject({
    model: "p/b", attempted: ["p/a", "p/b"],
  })
})

test.each([true, false])("a failed release-index read never authorizes failover (released: %s)", async released => {
  const child = fixture(), lead = fixture()
  lead.ctx.storage = child.ctx.storage
  await child.runtime.setup()
  await lead.runtime.setup()
  await child.runtime.register("lead", "worker", decision())
  await child.hooks.get("prompt")!({
    sessionID: "child", prompt: {text: 'You are "worker"\nYour task:\nDocs'},
  })
  if (released)
    await lead.teamMessage.execute({to: "worker", model: "p/c"}, {sessionID: "lead"})
  const get = child.ctx.storage.get
  child.ctx.storage.get = async k => {
    if (k.startsWith("runtime-member-release-")) throw Error("offline")
    return get(k)
  }
  const failure = { sessionID: "child", model: model("p/a"),
    error: { status: 503, message: "down" }, decision: { retry: false } }
  await child.hooks.get("retry")!(failure)
  expect(child.switches).toEqual([])
  expect(failure.decision.retry).toBe(false)
  child.ctx.storage.get = get
  await child.hooks.get("retry")!(failure)
  expect(child.switches).toEqual(released ? [] : ["p/b"])
})

test.each(["retry", "prompt"])(
  "a delayed %s switch cannot outrank an explicit release",
  async (kind) => {
    const { runtime, hooks, info, ctx, teamMessage, setAvailable } = fixture()
    await runtime.register("lead", "worker", decision())
    await runtime.setup()
    await hooks.get("prompt")!({
      sessionID: "child",
      prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
    })
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let pause = true
    const original = ctx.session.switchModel
    ctx.session.switchModel = async (options: any) => {
      if (pause) {
        started.resolve()
        await resume.promise
      }
      return original(options)
    }
    let operation: Promise<void>
    let event: any
    if (kind === "retry") {
      event = {
        sessionID: "child",
        model: model("p/a"),
        error: { type: "provider.internal", message: "down", status: 503 },
        decision: { retry: false },
      }
      operation = hooks.get("retry")!(event)
    } else {
      setAvailable(["p/b"])
      operation = hooks.get("prompt")!({
        sessionID: "child",
        prompt: { text: "continue" },
      })
    }
    await started.promise
    pause = false
    await teamMessage.execute(
      { to: "worker", model: "p/a" },
      { sessionID: "lead" },
    )
    resume.resolve()
    await operation
    expect(info.model).toEqual(model("p/a"))
    expect(runtime.snapshot("child")).toBeUndefined()
    expect(await (runtime as any).sessionState("child")).toBeUndefined()
    if (kind === "retry") expect(event.decision).toEqual({ retry: false })
  },
)

test("the latest explicit choice wins while an older retry waits for the catalog", async () => {
  const { runtime, hooks, r, info, teamMessage } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  r.available = async () => {
    started.resolve()
    await resume.promise
    return ["p/a", "p/b", "p/c"]
  }
  const event: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.internal", message: "down", status: 503 },
    decision: { retry: true, delay: 100 },
  }
  const operation = hooks.get("retry")!(event)
  await started.promise
  await teamMessage.execute(
    { to: "worker", model: "p/b" },
    { sessionID: "lead" },
  )
  await teamMessage.execute(
    { to: "worker", model: "p/c" },
    { sessionID: "lead" },
  )
  resume.resolve()
  await operation
  expect(event.decision).toEqual({ retry: false })
  expect(info.model).toEqual(model("p/c"))
  expect(runtime.snapshot("child")).toBeUndefined()
})

test("an explicit choice during the first worktree prompt survives handoff", async () => {
  const lead = fixture(), child = fixture()
  child.ctx.storage = lead.ctx.storage
  await lead.runtime.setup()
  await child.runtime.setup()
  await lead.runtime.register("lead", "worker", decision())
  const removed = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const remove = child.ctx.storage.remove
  let pause = true
  child.ctx.storage.remove = async (key) => {
    await remove(key)
    if (pause && key.startsWith("runtime-v1-")) {
      pause = false
      removed.resolve()
      await resume.promise
    }
  }
  const prompt = child.hooks.get("prompt")!({
    sessionID: "child", prompt: { text: 'You are "worker"\nYour task:\nDocs' },
  })
  await removed.promise
  try {
    await lead.teamMessage.execute({ to: "worker", model: "p/a" }, { sessionID: "lead" })
  } finally {
    resume.resolve()
  }
  await prompt
  const failure = {
    sessionID: "child", model: model("p/a"),
    error: { status: 503, message: "unavailable" }, decision: { retry: false },
  }
  await child.hooks.get("retry")!(failure)
  expect(failure.decision).toEqual({ retry: false })
  expect(child.info.model).toEqual(model("p/a"))
  expect(child.runtime.snapshot("child")).toBeUndefined()
})

test("a model update with empty text uses Ensemble's model-only path once", async () => {
  const { runtime, teamMessage } = fixture()
  const calls: unknown[] = []
  teamMessage.execute = async (input: { model?: string; text?: string }) => {
    calls.push(input)
    return input.model && !input.text ? "model updated" : "message delivered"
  }
  await runtime.setup()
  const input = { to: "worker", model: "p/a", text: "", force: true }
  expect(await teamMessage.execute(input, { sessionID: "lead" })).toBe("model updated")
  expect(calls).toEqual([input])
})

test("model reassertion does not retry authorization or post-response failures", async () => {
  const { runtime, hooks, info, switches } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  const unavailable: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.internal", message: "down", status: 503 },
    decision: { retry: false },
  }
  await hooks.get("retry")!(unavailable)
  expect(info.model).toEqual(model("p/b"))
  info.model = model("p/a")
  const unauthorized: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.invalid-request", message: "unauthorized", status: 401 },
    decision: { retry: false },
  }
  await hooks.get("retry")!(unauthorized)
  expect(unauthorized.decision).toEqual({ retry: false })
  expect(switches).toEqual(["p/b"])
  await hooks.get("http.request")!({
    sessionID: "child",
    kind: "primary",
    model: model("p/a"),
  })
  await hooks.get("http.response")!({
    sessionID: "child",
    kind: "primary",
    model: model("p/a"),
  })
  const afterResponse: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.transport", message: "socket hang up" },
    decision: { retry: false },
  }
  await hooks.get("retry")!(afterResponse)
  expect(afterResponse.decision).toEqual({ retry: false })
  expect(switches).toEqual(["p/b"])
})

test("a catalog read failure is not reported as model-pool exhaustion", async () => {
  const { runtime, hooks, r, rows } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  r.available = async () => {
    throw new Error("catalog offline")
  }
  const event: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.internal", message: "down", status: 503 },
    decision: { retry: true, delay: 100 },
  }
  await hooks.get("retry")!(event)
  expect(event.decision).toEqual({ retry: true, delay: 100 })
  expect(rows.at(-1)).toMatchObject({
    outcome: "catalog-unavailable",
    fallback_used: false,
  })
})

test.each(["before retry", "during catalog read"])("a direct host switch %s wins over a late request failure", async when => {
  const { runtime, hooks, info, r, switches } = fixture()
  r.models = new ModelPool(config({ models: { fast: ["p/a", "p/b", "p/c"] } }))
  await runtime.setup()
  await runtime.register("lead", "worker", decision())
  await hooks.get("prompt")!({ sessionID: "child", prompt: {text: 'You are "worker"\nYour task:\nDocs'} })
  const failure = (id: string) => ({ sessionID: "child", model: model(id),
    error: { status: 503, message: "down" }, decision: { retry: true } })
  await hooks.get("retry")!(failure("p/a"))
  if (when === "before retry") info.model = model("p/a")
  else r.available = async () => { info.model = model("p/a"); return ["p/a", "p/b", "p/c"] }
  const late = failure("p/b")
  await hooks.get("retry")!(late)
  expect(switches).toEqual(["p/b"])
  expect(info.model).toEqual(model("p/a"))
  expect(late.decision.retry).toBe(false)
})

test("a message error after Ensemble's model update still releases management", async () => {
  const { runtime, hooks, info, teamMessage } = fixture()
  const calls: unknown[] = []
  teamMessage.execute = async (input: any) => {
    calls.push(input)
    if (input.text === "approve") throw new Error("not in plan approval mode")
  }
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  await expect(
    teamMessage.execute(
      { to: "worker", model: "p/a", text: "approve", approve: true },
      { sessionID: "lead" },
    ),
  ).rejects.toThrow("plan approval")
  expect(calls).toHaveLength(2)
  expect(calls[0]).toMatchObject({ model: "p/a", text: undefined })
  expect(calls[1]).toMatchObject({ model: undefined, text: "approve" })
  expect(info.model).toEqual(model("p/a"))
  expect(runtime.snapshot("child")).toBeUndefined()
  const event: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.internal", message: "down", status: 503 },
    decision: { retry: false },
  }
  await hooks.get("retry")!(event)
  expect(event.decision).toEqual({ retry: false })
})

test("an abandoned change marker expires without disabling a new generation", async () => {
  const { runtime, hooks, ctx } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  const marker = (runtime as any).changeKey("lead", "worker", "crashed")
  await ctx.storage.set(marker, { model: "p/a", started: 1 })
  expect(await (runtime as any).changing("lead", "worker")).toBe(false)
  expect(await ctx.storage.get(marker)).toBeUndefined()
  expect(await (runtime as any).sessionState("child")).toMatchObject({
    model: "p/a",
  })
})

test.each(["prompt-reassert", "retry-reassert"])(
  "a delayed managed reassertion in %s cannot overwrite an explicit model",
  async (kind) => {
    const { runtime, hooks, info, ctx, teamMessage } = fixture()
    await runtime.register("lead", "worker", decision())
    await runtime.setup()
    await hooks.get("prompt")!({
      sessionID: "child",
      prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
    })
    await hooks.get("retry")!({
      sessionID: "child",
      model: model("p/a"),
      error: { type: "provider.internal", message: "down", status: 503 },
      decision: { retry: false },
    })
    expect(info.model).toEqual(model("p/b"))
    // Reassert only a missing host selection, or a stale failed request for
    // which the host still has the managed model selected.
    if (kind === "prompt-reassert") info.model = undefined
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let pause = true
    const original = ctx.session.switchModel
    ctx.session.switchModel = async (options: any) => {
      if (pause) {
        started.resolve()
        await resume.promise
      }
      return original(options)
    }
    let operation: Promise<void>
    let event: any
    if (kind === "retry-reassert") {
      event = {
        sessionID: "child",
        model: model("p/a"),
        error: { type: "provider.internal", message: "down", status: 503 },
        decision: { retry: true, delay: 100 },
      }
      operation = hooks.get("retry")!(event)
    } else {
      operation = hooks.get("prompt")!({
        sessionID: "child",
        prompt: { text: "continue" },
      })
    }
    await started.promise
    pause = false
    await teamMessage.execute(
      { to: "worker", model: "p/a" },
      { sessionID: "lead" },
    )
    resume.resolve()
    await operation
    expect(info.model).toEqual(model("p/a"))
    expect(runtime.snapshot("child")).toBeUndefined()
    expect(await (runtime as any).sessionState("child")).toBeUndefined()
    if (kind === "retry-reassert")
      expect(event.decision).toEqual({ retry: false })
  },
)

test("a release during failover audit prevents the retry decision", async () => {
  const { runtime, hooks, r, rows, info, teamMessage } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  r.audit.record = async (row: Entry) => {
    started.resolve()
    await resume.promise
    rows.push(row)
  }
  const event: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.internal", message: "down", status: 503 },
    decision: { retry: true, delay: 100 },
  }
  const operation = hooks.get("retry")!(event)
  await started.promise
  await teamMessage.execute(
    { to: "worker", model: "p/a" },
    { sessionID: "lead" },
  )
  resume.resolve()
  await operation
  expect(event.decision).toEqual({ retry: false })
  expect(info.model).toEqual(model("p/a"))
  expect(runtime.snapshot("child")).toBeUndefined()
})

test("a rejected concurrent change cannot remove another call's marker", async () => {
  const { runtime, hooks, teamMessage } = fixture()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  teamMessage.execute = async ({ model }: { model: string }) => {
    if (model === "bad") throw new Error("invalid")
    started.resolve()
    await release.promise
  }
  await runtime.register("lead", "worker", decision())
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  const valid = teamMessage.execute(
    { to: "worker", model: "p/a" },
    { sessionID: "lead" },
  )
  await started.promise
  const rejected = teamMessage.execute(
      { to: "worker", model: "bad" },
      { sessionID: "lead" },
    ).then(() => "accepted", (err: Error) => err.message)
  expect(await (runtime as any).changing("lead", "worker")).toBe(true)
  expect(await (runtime as any).sessionState("child")).toBeUndefined()
  release.resolve()
  await valid
  expect(await rejected).toBe("invalid")
  expect(await (runtime as any).changing("lead", "worker")).toBe(false)
})

test("overlapping accepted changes leave the last requested model active", async () => {
  const { runtime, hooks, teamMessage, ctx, info } = fixture()
  await runtime.setup()
  await runtime.register("lead", "worker", decision())
  await hooks.get("prompt")!({
    sessionID: "child", prompt: {text: 'You are "worker"\nYour task:\nDocs'},
  })
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  const apply = ctx.session.switchModel
  ctx.session.switchModel = async o => {
    if (o.model.id === "b") { started.resolve(); await finish.promise }
    return apply(o)
  }
  const change = (model: string) => teamMessage.execute({to: "worker", model}, {sessionID: "lead"})
  const first = change("p/b")
  await started.promise
  const last = change("p/c")
  finish.resolve()
  await Promise.all([first, last])
  expect(info.model).toEqual(model("p/c"))
})

test.each([
  ["fallback", "p/b"], ["user", "p/b"], ["fallback", undefined], ["user", undefined],
] as const)("detached native delivery cannot roll back a later choice (%s spawn, first model %s)", async (source, firstModel) => {
  const lead = fixture(), child = fixture()
  child.ctx.storage = lead.ctx.storage
  lead.ctx.session.switchModel = child.ctx.session.switchModel
  let configured = "p/a"
  const resume = Promise.withResolvers<void>()
  let dispatched: Promise<void> | undefined
  lead.teamMessage.execute = async (input: { model?: string; text?: string }) => {
    if (input.model) configured = input.model
    if (input.text) {
      // Ensemble 0.21.5 starts promptAsync without awaiting its switch + prompt.
      const selected = configured
      dispatched = resume.promise.then(async () => {
        await child.ctx.session.switchModel({ model: model(selected) })
        await child.hooks.get("prompt")!({ sessionID: "child", delivery: "queue",
          prompt: {text: `[Team message from lead]: ${input.text}`} })
      })
      return {content: "Message sent to worker."}
    }
  }
  await lead.runtime.setup()
  await child.runtime.setup()
  await lead.runtime.register("lead", "worker", decision(source))
  await child.hooks.get("prompt")!({ sessionID: "child", prompt: {text: 'You are "worker"\nYour task:\nDocs'} })
  await lead.teamMessage.execute({to: "worker", model: firstModel, text: "first"}, {sessionID: "lead"})
  await lead.teamMessage.execute({to: "worker", model: "p/c"}, {sessionID: "lead"})
  resume.resolve()
  await dispatched
  expect(configured).toBe("p/c")
  expect(child.info.model).toEqual(model("p/c"))
  expect([...lead.store.keys()].filter(k => k.startsWith("runtime-delivery-"))).toEqual([])
  expect(child.runtime.snapshot("child")).toBeUndefined()
})

test.each(["before native switch", "after native switch", "native no-op", "receiver write outage"])("queued message respects the picker: %s", async timing => {
  const x = fixture()
  const history: object[] = []
  Object.assign(x.ctx.session, {context: async () => history})
  const select = async (id: string) => {
    const previous = x.info.model
    if (previous.id === model(id).id) return
    const selected = model(id)
    history.push({id: String(history.length), type: "model-switched", time: {created: Date.now()}, model: selected, previous})
    await x.ctx.session.switchModel({model: selected})
  }
  await x.runtime.setup()
  await x.runtime.register("lead", "worker", decision())
  await x.hooks.get("prompt")!({sessionID: "child", prompt: {text: 'You are "worker"\nYour task:\nDocs'}})
  await x.hooks.get("retry")!({sessionID: "child", model: model("p/a"), error: {status: 503, message: "down"}, decision: {retry: false}})
  expect(x.info.model.id).toBe("b")
  if (timing === "native no-op") await select("p/a")
  await x.teamMessage.execute({to: "worker", text: "hello"}, {sessionID: "lead"})
  if (timing === "before native switch" || timing === "receiver write outage") await select("p/c")
  await select("p/a")
  if (timing === "after native switch") await select("p/c")
  let failures = 0
  if (timing === "receiver write outage") {
    const set = x.ctx.storage.set
    x.ctx.storage.set = async (k, v) => {
      if (k.startsWith("runtime-member-release-")) { failures++; throw Error("offline") }
      return set(k, v)
    }
  }
  await x.hooks.get("prompt")!({sessionID: "child", delivery: "queue", prompt: {text: "[Team message from lead]: hello"}})
  expect(x.info.model.id).toBe(timing === "native no-op" ? "a" : "c")
  expect(x.runtime.snapshot("child")).toBeUndefined()
  if (timing === "receiver write outage") expect(failures).toBe(2)
})

test("lost deliveries expire and are pruned on restart without storing the message", async () => {
  const x = fixture(), restarted = fixture()
  await x.runtime.setup()
  await x.runtime.register("lead", "worker", decision())
  await x.hooks.get("prompt")!({sessionID:"child", prompt:{text:'You are "worker"\nYour task:\nDocs'}})
  await x.hooks.get("retry")!({sessionID:"child", model:model("p/a"), error:{status:503,message:"down"}, decision:{retry:false}})
  const text = "private task description"
  await x.teamMessage.execute({to:"worker", text}, {sessionID:"lead"})
  const [k, v] = [...x.store.entries()].find(([k]) => k.startsWith("runtime-delivery-"))!
  expect(JSON.stringify([k,v])).not.toContain(text)
  expect((v as {expires:number}).expires).toBeGreaterThan(Date.now())
  const expired = {...v as object, expires: Date.now() - 1}
  x.store.set(k, expired)
  x.info.model = model("p/a")
  await x.hooks.get("prompt")!({sessionID:"child", delivery:"queue", prompt:{text:`[Team message from lead]: ${text}`}})
  expect(x.info.model.id).toBe("a")
  // An orphan with no further matching prompt must also be collected.
  x.store.set(k, expired)
  restarted.ctx.storage = x.ctx.storage
  await restarted.runtime.setup()
  expect(x.store.has(k)).toBe(false)
})

test.each(["lookup", "write", "cleanup", "scan"])("receipt %s failure preserves native message semantics", async fault => {
  const x = fixture()
  let sends = 0
  const content = fault === "cleanup" ? "Message stored for worker" : "Message sent to worker."
  x.teamMessage.execute = async () => { sends++; return {content} }
  await x.runtime.setup()
  await x.runtime.register("lead", "worker", decision())
  await x.hooks.get("prompt")!({sessionID: "child", prompt: {text: 'You are "worker"\nYour task:\nDocs'}})
  const offline = async () => { throw Error("offline") }
  if (fault === "write") x.ctx.storage.set = offline
  if (fault === "lookup") x.ctx.storage.get = offline
  if (fault === "cleanup") x.ctx.storage.remove = offline
  expect(await x.teamMessage.execute({to: "worker", text: "hello"}, {sessionID: "lead"})).toEqual({content})
  if (fault === "scan") {
    x.ctx.storage.scan = offline
    await x.hooks.get("prompt")!({sessionID: "child", delivery: "queue", prompt: {text: "[Team message from lead]: hello"}})
  }
  expect(sends).toBe(1)
})

test.each(["invalid", "shutdown"])(
  "a rejected model change (%s) preserves runtime management",
  async (kind) => {
    const { runtime, hooks, teamMessage, setMemberStatus } = fixture()
    await runtime.register("lead", "worker", decision())
    await runtime.setup()
    await hooks.get("prompt")!({
      sessionID: "child",
      prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
    })
    if (kind === "shutdown") setMemberStatus("shutdown")
    await expect(
      teamMessage.execute(
        { to: "worker", model: kind === "invalid" ? "bad" : "p/b" },
        { sessionID: "lead" },
      ),
    ).rejects.toThrow()
    expect(runtime.snapshot("child")).toMatchObject({ model: "p/a" })
    const event: any = {
      sessionID: "child",
      model: model("p/a"),
      error: { type: "provider.internal", message: "down", status: 503 },
      decision: { retry: false },
    }
    await hooks.get("retry")!(event)
    expect(event.decision).toEqual({ retry: true, delay: 0 })
  },
)

test("expired pending bindings are removed from shared storage", async () => {
  const { runtime, hooks, store } = fixture()
  await runtime.register("lead", "worker", decision())
  for (const value of store.values())
    if (typeof value === "object" && value)
      (value as { created: number }).created = 0
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  expect(runtime.snapshot("child")).toBeUndefined()
  expect([...store.keys()].filter((key) => key.startsWith("runtime-v1-"))).toEqual(
    [],
  )
})

test("explicit models are never bound or replaced by runtime failover", async () => {
  const { runtime, hooks, switches, rows } = fixture()
  await runtime.register("lead", "worker", decision())
  await runtime.register("lead", "worker", decision("user"))
  await runtime.setup()
  await hooks.get("prompt")!({
    sessionID: "child",
    prompt: { text: 'You are "worker"\nYour task:\nDocumentation' },
  })
  expect(runtime.snapshot("child")).toBeUndefined()
  const event: any = {
    sessionID: "child",
    model: model("p/a"),
    error: { type: "provider.internal", message: "down", status: 503 },
    decision: { retry: false },
  }
  await hooks.get("retry")!(event)
  expect(event.decision).toEqual({ retry: false })
  expect(switches).toEqual([])
  expect(rows).toEqual([])
})

test("model error classification excludes cancellation, auth and task errors", () => {
  expect(isModelUnavailable({ message: "missing", status: 404 })).toBe(true)
  expect(isModelUnavailable({ message: "limited", status: 429 })).toBe(true)
  expect(isModelUnavailable({ message: "down", status: 503 })).toBe(true)
  expect(
    isModelUnavailable({ type: "provider.transport", message: "transport" }),
  ).toBe(true)
  expect(isModelUnavailable({ message: "unauthorized", status: 401 })).toBe(false)
  expect(isModelUnavailable({ message: "bad request", status: 400 })).toBe(false)
  expect(isModelUnavailable({ message: "request aborted" })).toBe(false)
})
