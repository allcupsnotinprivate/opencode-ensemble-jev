import { Plugin } from "@opencode/plugin"

// Keep the real peer executor, database and queued prompt; pause just its
// detached host switch until the lead has received the next update's result.
const peer: string = "@hueyexe/opencode-ensemble"
const { default: ensemble } = await import(peer)
export default Plugin.define({
  id: "ensemble",
  async setup(ctx) {
    const firstSwitched = Promise.withResolvers<void>()
    return ensemble.setup({
      ...ctx,
      session: {
        ...ctx.session,
        async switchModel(input: Parameters<typeof ctx.session.switchModel>[0]) {
          if (process.env.JEV_FIXTURE_OVERLAP && input.model.id === "probed")
            await firstSwitched.promise
          if (input.model.id === "balanced") {
            await fetch(process.env.JEV_FIXTURE_GATE!, {signal: AbortSignal.timeout(15000)})
            // Same host operation as the model picker, after the lead's last
            // team_message but immediately before the older native switch.
            if (process.env.JEV_FIXTURE_MANUAL)
              await ctx.session.switchModel({...input, model: {...input.model, id: process.env.JEV_FIXTURE_MANUAL}})
          }
          return ctx.session.switchModel(input)
        },
        async prompt(input: Parameters<typeof ctx.session.prompt>[0]) {
          if (process.env.JEV_FIXTURE_OVERLAP && input.text.endsWith("Check detached delivery.")) {
            firstSwitched.resolve()
            await fetch(`${process.env.JEV_FIXTURE_GATE}/second-turn`, {signal: AbortSignal.timeout(15000)})
          }
          return ctx.session.prompt(input)
        },
      },
    })
  },
})
