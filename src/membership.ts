import type { Plugin } from "@opencode/plugin"
import { EnsembleRpc } from "@hueyexe/opencode-ensemble/rpc"
import { z } from "zod"

type Session = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
const membership = z.object({ team: z.string().nullable() })

export async function isTeammate(ctx: Plugin.Context, sid: string, child: Session) {
  if (!child.parentID) return false
  const key = `ensemble-child-v1-${sid}`
  if (await ctx.storage.get(key) === true) return true
  // Session-scoped team permissions are assigned by Ensemble at creation.
  // RPC also recognizes an existing member whose permissions have changed.
  if (!child.permissions?.some(p => p.action === "team_message" && p.effect === "allow")) {
    const member = membership.parse(await ctx.rpc(EnsembleRpc).teamContext({ sessionID: sid }))
    if (!member.team) return false
    const parent = membership.parse(await ctx.rpc(EnsembleRpc).teamContext({ sessionID: child.parentID }))
    if (parent.team !== member.team) return false
  }
  await ctx.storage.set(key, true)
  return true
}
