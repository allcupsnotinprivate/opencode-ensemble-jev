import { test, expect } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { ensemble } from "../src/ensemble"
import type { Router } from "../src/routing/strategic"
import type { Entry } from "../src/telemetry"
import { config } from "../src/config"
import { ModelPool } from "../src/routing/model"

test("admit before assessment; equal call IDs in different sessions retain their own models", async () => {
  const rows: Entry[] = [],
    calls: string[] = []
  const models = ["p/a", "p/b"]
  let available = models
  const wait = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const late = new AbortController()
  const duringRegistration = new AbortController()
  const cancelled: string[] = []
  const executed: string[] = []
  const c = config({
    models: { fast: models },
    parallelism: { maxAgents: 1 },
  })
  const r = {
    c,
    models: new ModelPool(c),
    available: async () => available,
    route: async (sid: string, t: { model: string }) => {
      calls.push(sid)
      if (sid === "cancel") late.abort()
      if (sid === "catalog") available = ["p/b"]
      if (sid === "first") {
        started.resolve()
        await wait.promise
      }
      return {
        tier: "fast",
        model: t.model,
        source: sid === "catalog" ? "fallback" : "user",
      }
    },
    audit: {
      record: async (row: Entry) => {
        rows.push(row)
      },
    },
  }
  type Invoke = (
    input: { model: string; name: string; prompt: string },
    context: { sessionID: string; id: string; signal: AbortSignal },
  ) => Promise<string>
  const def: { execute: Invoke } = {
    execute: async (a, context) => {
      executed.push(context.sessionID)
      if (a.name === "bad") throw Error("executor failed")
      return a.model
    },
  }
  const ctx = {
    rpc: () => ({
      teamContext: async ({ sessionID }: { sessionID: string }) => ({
        team: "fixture",
        members: sessionID === "full" ? [{ status: "busy" }] : [],
      }),
    }),
    tool: {
      transform: (fn: Function) =>
        fn({ update: (_: string, edit: Function) => edit(def) }),
    },
    session: { hook: () => {} },
  }
  await ensemble(ctx as unknown as Plugin.Context, r as unknown as Router, {
    register: async (sid: string) => {
      if (sid === "register-cancel") duringRegistration.abort()
    },
    cancel: async (sid: string, name: string) => {
      cancelled.push(`${sid}/${name}`)
    },
  })
  const run = (sid: string, model: string, name = "ok") =>
    def.execute(
      { name, model, prompt: "fixture" },
      {
        sessionID: sid,
        id: "same",
        signal: sid === "register-cancel"
          ? duringRegistration.signal
          : sid === "cancel" ? late.signal : new AbortController().signal,
      },
    )
  const first = run("first", "p/a")
  await started.promise
  try {
    await expect(run("first", "p/b")).rejects.toThrow("busy")
    await expect(run("full", "p/b")).rejects.toThrow("agent limit")
    expect(await run("second", "p/b")).toBe("p/b")
  } finally {
    wait.resolve()
  }
  expect(await first).toBe("p/a")
  expect(await run("catalog", "p/a")).toBe("p/b")
  await expect(run("third", "p/b", "bad")).rejects.toThrow("executor failed")
  await expect(run("cancel", "p/b")).rejects.toThrow()
  await expect(run("register-cancel", "p/b")).rejects.toThrow()
  expect(executed).not.toContain("register-cancel")
  expect(cancelled).toContain("register-cancel/ok")
  expect(calls).toEqual(["first", "second", "catalog", "third", "cancel", "register-cancel"])
  expect(rows.map((e) => [e.session_id, e.spawn_state, e.outcome])).toEqual([
    ["first", "rejected", "admission-busy"],
    ["full", "rejected", "team-at-limit"],
    ["second", "spawned", "ensemble-accepted"],
    ["first", "spawned", "ensemble-accepted"],
    ["catalog", undefined, "catalog-model-unavailable"],
    ["catalog", "spawned", "ensemble-accepted"],
    ["third", "rejected", "ensemble-error"],
    ["cancel", "rejected", "cancelled"],
    ["register-cancel", "rejected", "cancelled"],
  ])
})
