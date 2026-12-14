import type { Plugin } from "@opencode/plugin"
import { EnsembleRpc } from "@hueyexe/opencode-ensemble/rpc"
import { z } from "zod"
import { Router, type RoutingDecision } from "./routing/strategic"
import type { ModelRuntime } from "./runtime"
import { realpath } from "node:fs/promises"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { roleList } from "./routing/policy"
import { isTeammate } from "./membership"
const git = promisify(execFile)
type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
async function verifiedCheckout(child: Session, parent: Session) {
  const rule = child.permissions?.find(p =>
    p.action === "edit" && p.effect === "allow" &&
    p.resource.startsWith("/") && p.resource.endsWith("/**"))
  if (!rule) return
  try {
    const cwd = parent.location.directory
    const [target, shared, current, list, parentRoot] = await Promise.all([
      realpath(rule.resource.slice(0, -3)),
      realpath(parent.location.directory),
      realpath(child.location.directory),
      git("git", ["worktree", "list", "--porcelain", "-z"], { cwd }),
      git("git", ["rev-parse", "--show-toplevel"], { cwd })
        .then(({ stdout }) => realpath(stdout.replace(/\n$/, ""))),
    ])
    if (target !== parentRoot && list.stdout.split("\0").includes(`worktree ${target}`))
      return { target, shared, current }
  } catch {
    // Missing or unverifiable checkout: leave the writer blocked.
  }
}
async function isWriter(ctx: Plugin.Context, sid: string, child: Session) {
  if (!child.parentID) return false
  // Ensemble marks read-only teammates by denying both edit and shell.
  // Never assume a built-in agent name still has its original permissions.
  const denied = (action: string) =>
    child.permissions
      ?.filter((p) => p.action === action && p.resource === "*")
      .at(-1)?.effect === "deny"
  if (denied("edit") && denied("shell")) return false
  try { return await isTeammate(ctx, sid, child) }
  catch { return "unknown" as const }
}

export const role = (s: unknown) => roleList.find((r) => r === s) ?? "build"
const spawn = z
  .object({
    prompt: z.string(),
    name: z.string(),
    agent: z.string().nullish(),
    claim_task: z.string().optional(),
    model: z.string().optional(),
  })
  .passthrough()
const team = z.object({
  team: z.string(),
  members: z.array(z.object({ status: z.string() })),
})
export async function ensemble(
  ctx: Plugin.Context,
  r: Router,
  runtime?: Pick<ModelRuntime, "register" | "cancel">,
) {
  const pending = new Set<string>()
  // Admission checks belong inside the executor: an observational hook is not
  // a reliable veto. Preserve the original executor, permissions and context.
  await ctx.tool.transform((editor) =>
    editor.update("team_spawn", (def) => {
      const execute = def.execute
      def.execute = async (input, context) => {
        const sid = context.sessionID
        const started = Date.now()
        let locked = false,
          reason = "admission-busy"
        let d: RoutingDecision | undefined
        let runtimeName: string | undefined
        const terminal = (state: "spawned" | "rejected") =>
          r.audit.record({
            session_id: sid,
            call_id: context.id,
            task_id: d?.taskId,
            trigger: "spawn",
            decision_type: "spawn-result",
            decision: state,
            spawn_state: state,
            selected_model: d?.model,
            previous_model: d?.previousModel,
            outcome: reason,
            fallback_used:
              d?.source === "fallback" ||
              d?.reason === "catalog-model-unavailable",
            latency_ms: Date.now() - started,
          })
        try {
          if (pending.has(sid))
            throw new Error(
              "Spawn admission busy; wait for the previous spawn result",
            )
          pending.add(sid)
          locked = true
          reason = "team-unavailable"
          const state = team.parse(
            await ctx.rpc(EnsembleRpc).teamContext({ sessionID: sid }),
          )
          if (
            state.members.filter((m) => m.status !== "shutdown").length >=
            r.c.parallelism.maxAgents
          ) {
            reason = "team-at-limit"
            throw new Error("Team at agent limit")
          }
          reason = "invalid-spawn-input"
          const a = spawn.parse(input)
          reason = "routing-failed"
          d = await r.route(
            sid,
            {
              description: a.prompt,
              taskId: a.claim_task,
              role: role(a.agent),
              trigger: "spawn",
              model: a.model,
              callId: context.id,
            },
            context.signal,
          )
          const validated = r.models.revalidate(
            await r.available(),
            d,
            sid,
            d.source === "user",
          )
          if (validated.model !== d.model) {
            const previousModel = d.model
            d = {
              ...d,
              ...validated,
              previousModel,
              reason: "catalog-model-unavailable",
            }
            await r.audit.record({
              session_id: sid,
              call_id: context.id,
              task_id: d.taskId,
              trigger: "spawn",
              decision_type: "model-fallback",
              decision: d.tier,
              selected_model: d.model,
              previous_model: previousModel,
              fallback_used: true,
              outcome: d.reason,
              latency_ms: Date.now() - started,
            })
          }
          reason = "cancelled"
          context.signal.throwIfAborted()
          runtimeName = a.name
          await runtime?.register(sid, runtimeName, d)
          context.signal.throwIfAborted()
          reason = "ensemble-error"
          const result = await execute(
            {
              ...a,
              model: d.model,
              worktree: d.worktree || a.worktree === true,
              plan_approval: a.plan_approval === true || d.planning,
            },
            context,
          )
          reason = "ensemble-accepted"
          if (d.source !== "user") r.models.assigned(sid, d)
          await terminal("spawned")
          return result
        } catch (error) {
          if (runtimeName) await runtime?.cancel(sid, runtimeName)
          await terminal("rejected")
          throw error
        } finally {
          if (locked) pending.delete(sid)
        }
      }
    }),
  )
  // Ensemble's worktree error path still admits the child's first prompt.
  // Apply a session-level deny before its first dispatch in the shared location.
  if (r.c.parallelism.requireWorktreeForWriters)
    await ctx.session.hook("prompt", async (e) => {
      const child = await ctx.session.get({ sessionID: e.sessionID })
      // Only a confirmed member may receive a persistent permission update.
      // The context hook checks again before the host exposes any tools.
      if (!child.parentID || await isWriter(ctx, e.sessionID, child) !== true) return
      const parent = await ctx.session.get({ sessionID: child.parentID })
      const checkout = await verifiedCheckout(child, parent)
      if (checkout && checkout.current === checkout.target) return
      if (checkout && checkout.current === checkout.shared) {
        await ctx.session.move({ sessionID: e.sessionID, directory: checkout.target })
        return // dispatch independently confirms the effective location
      }
      await ctx.session.update({
        sessionID: e.sessionID,
        permissions: [{ action: "*", resource: "*", effect: "deny" }],
      })
      e.prompt.text =
        "Worktree isolation failed. Stop and report the failure without using tools."
    })
  if (r.c.parallelism.requireWorktreeForWriters)
    await ctx.session.hook("context", async (e) => {
      const child = await ctx.session.get({ sessionID: e.sessionID })
      const writer = await isWriter(ctx, e.sessionID, child)
      if (!writer) return
      const checkout = writer === true
        ? await verifiedCheckout(child, await ctx.session.get({ sessionID: child.parentID! }))
        : undefined
      if (
        !checkout || checkout.current !== checkout.target ||
        checkout.target !== await realpath(ctx.location.directory).catch(() => undefined)
      ) {
        e.tools = {}
        e.system.push({
          type: "text",
          text: "Writer isolation unconfirmed. Stop; report to the lead.",
        })
      }
    })
}
