import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ensemble } from "../src/ensemble"
import { config } from "../src/config"

test("unknown membership denies only the current dispatch and recovers without changing permissions", async () => {
  const hooks = new Map<string, Function>()
  let unavailable = true, updates = 0
  const ctx = {
    tool: { transform() {} },
    storage: { get: async () => { if (unavailable) throw Error("offline") } },
    rpc: () => ({ teamContext: async () => ({ team: null }) }),
    session: {
      hook: (key: string, fn: Function) => hooks.set(key, fn),
      get: async () => ({ parentID: "lead", permissions: [] }),
      update: async () => { updates++ },
    },
  }
  await ensemble(ctx as any, { c: config({}) } as any)
  await hooks.get("prompt")!({ sessionID: "ordinary", prompt: { text: "work" } })
  const dispatch = async () => {
    const event = { sessionID: "ordinary", tools: { edit: {} }, system: [] }
    await hooks.get("context")!(event)
    return Object.keys(event.tools)
  }
  expect(await dispatch()).toEqual([])
  unavailable = false
  expect(await dispatch()).toEqual(["edit"])
  expect(updates).toBe(0)
})

test("dispatch requires a registered checkout even when the child already moved", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jev-isolation-")))
  try {
    const repo = join(root, "main"), target = join(root, "worker")
    await mkdir(repo)
    const nested = join(repo, "src")
    await mkdir(nested)
    await mkdir(target)
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo })
    git("init", "-q")
    git("-c", "user.name=fixture", "-c", "user.email=t@example.org",
      "commit", "-qm", "root", "--allow-empty")
    const hooks = new Map<string, Function>()
    const child = { parentID: "lead", title: "Renamed",
      permissions: [{ action: "edit", resource: `${target}/**`, effect: "allow" }],
      location: { directory: target } }
    const members = new Map()
    const ctx = { location: child.location, tool: { transform() {} },
      rpc: () => ({teamContext: async () => ({team: "fixture"})}),
      storage: {get: (k: string) => members.get(k), set: (k: string, v: unknown) => members.set(k,v)},
      session: {
      hook: (key: string, fn: Function) => hooks.set(key, fn),
      get: async ({sessionID}: {sessionID: string}) => sessionID === "worker"
        ? child : { location: {directory: nested} },
    } }
    await ensemble(ctx as any, { c: config({}) } as any)
    const tools = async () => {
      const event = {sessionID: "worker", tools: {edit: {}}, system: []}
      await hooks.get("context")!(event)
      return Object.keys(event.tools)
    }
    expect(await tools()).toEqual([])
    expect(members.get("ensemble-child-v1-worker")).toBe(true)
    git("worktree", "add", "--quiet", "--detach", target)
    expect(await tools()).toEqual(["edit"])
    child.location.directory = repo
    child.permissions[0].resource = `${repo}/**`
    expect(await tools()).toEqual([])
  } finally { await rm(root, { recursive: true, force: true }) }
})
