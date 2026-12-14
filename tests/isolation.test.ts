import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { ensemble } from "../src/ensemble"
import { config } from "../src/config"

test("dispatch requires a registered checkout even when the child already moved", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jev-isolation-")))
  try {
    const repo = join(root, "main"), target = join(root, "worker")
    await mkdir(repo)
    await mkdir(target)
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo })
    git("init", "-q")
    git("-c", "user.name=fixture", "-c", "user.email=t@example.org",
      "commit", "-qm", "root", "--allow-empty")
    const hooks = new Map<string, Function>()
    const child = { parentID: "lead", title: "Worker (@build teammate)",
      permissions: [{ action: "edit", resource: `${target}/**`, effect: "allow" }],
      location: { directory: target } }
    const ctx = { location: child.location, tool: { transform() {} }, session: {
      hook: (key: string, fn: Function) => hooks.set(key, fn),
      get: async ({sessionID}: {sessionID: string}) => sessionID === "worker"
        ? child : { location: {directory: repo} },
    } }
    await ensemble(ctx as any, { c: config({}) } as any)
    const tools = async () => {
      const event = {sessionID: "worker", tools: {edit: {}}, system: []}
      await hooks.get("context")!(event)
      return Object.keys(event.tools)
    }
    expect(await tools()).toEqual([])
    git("worktree", "add", "--quiet", "--detach", target)
    expect(await tools()).toEqual(["edit"])
  } finally { await rm(root, { recursive: true, force: true }) }
})
