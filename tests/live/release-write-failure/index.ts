import { Plugin } from "@opencode/plugin"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import router from "../../../src/index"

export default Plugin.define({
  id: router.id,
  async setup(ctx) {
    let injected = false
    return router.setup({
      ...ctx,
      storage: {
        ...ctx.storage,
        async set(key, value) {
          if (!injected && key.startsWith("runtime-member-release-")) {
            injected = true
            await writeFile(join(process.env.XDG_STATE_HOME!, "release-fault"), "injected")
            throw new Error("Fixture: transient release write failure")
          }
          return ctx.storage.set(key, value)
        },
      },
    })
  },
})
