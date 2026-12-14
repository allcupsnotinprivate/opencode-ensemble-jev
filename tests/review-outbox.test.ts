import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { ReviewOutbox } from "../src/review-outbox"

function fixture() {
  const store = new Map<string, unknown>()
  const delivered: unknown[] = []
  let storageAvailable = false
  let deliveryAvailable = false
  const ctx = {
    location: { project: { id: "project" } },
    storage: {
      set: async (key: string, value: unknown) => {
        if (!storageAvailable) throw new Error("storage unavailable")
        store.set(key, structuredClone(value))
      },
      get: async (key: string) => store.get(key),
      remove: async (key: string) => void store.delete(key),
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...store]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
      }),
    },
    session: {
      instructions: {
        entry: {
          put: async (value: unknown) => {
            if (!deliveryAvailable) throw new Error("delivery unavailable")
            delivered.push(value)
          },
        },
      },
    },
  }
  const outbox = new ReviewOutbox(ctx as unknown as Plugin.Context, {
    record: async () => {},
  } as any)
  return {
    ctx,
    outbox,
    store,
    delivered,
    setStorageAvailable: (value: boolean) => (storageAvailable = value),
    setDeliveryAvailable: (value: boolean) => (deliveryAvailable = value),
  }
}

test("acknowledging a slow light review cannot replace a deep review", async () => {
  const { ctx, outbox, store, setStorageAvailable } = fixture()
  setStorageAvailable(true)
  const instructions = new Map<string, string>()
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>()
  ctx.session.instructions.entry.put = async (input: unknown) => {
    const {key, value} = input as {key: string; value: string}
    if (value.includes("review: light")) { started.resolve(); await finish.promise }
    instructions.set(key, value)
  }
  const target = {sid: "child", lead: "lead", task: "board:1"}
  const light = outbox.enqueue({...target, level: "light"})
  await started.promise
  await outbox.enqueue({...target, level: "deep"})
  finish.resolve()
  await light
  expect([...instructions.values()].some(v => v.includes("review: deep"))).toBe(true)
  expect(store.size).toBe(0)
  await outbox.close()
})

test("the first durable-write failure remains queued and retries after recovery", async () => {
  const { outbox, store, delivered, setStorageAvailable, setDeliveryAvailable } =
    fixture()
  await outbox.restore()
  await outbox.enqueue({
    sid: "worker",
    lead: "lead",
    task: "board:task-1",
    level: "deep",
  })
  expect(store.size).toBe(0)
  expect(delivered).toHaveLength(0)
  setStorageAvailable(true)
  await (outbox as any).flush()
  expect(store.size).toBe(1)
  setDeliveryAvailable(true)
  await (outbox as any).flush()
  expect(delivered).toHaveLength(1)
  expect(store.size).toBe(0)
  await outbox.close()
})

test("a delivered review is removed only after the instruction is accepted", async () => {
  const { outbox, store, delivered, setStorageAvailable } = fixture()
  setStorageAvailable(true)
  await outbox.restore()
  await outbox.enqueue({
    sid: "worker",
    lead: "lead",
    task: "report:assignment",
    level: "light",
  })
  expect(store.size).toBe(1)
  expect(delivered).toHaveLength(0)
  await outbox.close()
})
