import { Plugin } from "@opencode/plugin"

// Keep the real peer executor, database and queued prompt; pause just its
// detached host switch until the lead has received the next update's result.
const peer: string = "@hueyexe/opencode-ensemble"
const { default: ensemble } = await import(peer)
export default Plugin.define({
  id: "ensemble",
  async setup(ctx) {
    return ensemble.setup({
      ...ctx,
      session: {
        ...ctx.session,
        async switchModel(input: Parameters<typeof ctx.session.switchModel>[0]) {
          if (input.model.id === "balanced")
            await fetch(process.env.JEV_FIXTURE_GATE!, {signal: AbortSignal.timeout(15000)})
          return ctx.session.switchModel(input)
        },
      },
    })
  },
})
