import { tiers, type Config, type Tier } from "../config"

const canonical = (model: string) => model.replace(/#default$/, "")
const sameModel = (a: string, b: string) => canonical(a) === canonical(b)
const includesModel = (models: readonly string[], model: string) =>
  models.some((candidate) => sameModel(candidate, model))

export type ModelSelection = {
  tier: Tier
  model: string
  previousModel?: string
}

type Options = {
  explicit?: string
  scope?: string
  exclude?: readonly string[]
  sameTier?: boolean
}

function order(c: Config, desired: Tier) {
  const allowed = tiers.slice(0, tiers.indexOf(c.budget.maxTier) + 1)
  const rank = Math.min(
    allowed.indexOf(desired) < 0
      ? allowed.length - 1
      : allowed.indexOf(desired),
    allowed.length - 1,
  )
  return [
    ...allowed.slice(0, rank + 1).reverse(),
    ...allowed.slice(rank + 1),
  ]
}

function unavailable(explicit?: string) {
  return new Error(
    explicit
      ? "Explicit model unavailable or outside policy"
      : "No available allowlisted model; configure .opencode/ensemble-jev.json",
  )
}

export function selectModel(
  c: Config,
  available: readonly string[],
  desired: Tier,
  explicit?: string,
) {
  for (const tier of order(c, desired)) {
    const model = c.models[tier].find(
      (m) => available.includes(m) && (!explicit || explicit === m),
    )
    if (model) return { tier, model }
  }
  throw unavailable(explicit)
}

/** Stateful only for rotation cursors; all policy and availability checks stay pure. */
export class ModelPool {
  private last = new Map<string, string>()

  constructor(private c: Config) {}

  assigned(scope: string, { tier, model }: ModelSelection) {
    if (this.c.routing.modelRotation !== "round-robin") return
    this.last.set(`${scope}\0${tier}`, model)
    if (this.last.size > 512) this.last.delete(this.last.keys().next().value!)
  }

  select(
    available: readonly string[],
    desired: Tier,
    options: Options = {},
  ): ModelSelection {
    const {
      explicit,
      scope = "",
      exclude = [],
      sameTier = false,
    } = options
    if (explicit) {
      const selected = selectModel(this.c, available, desired, explicit)
      if (includesModel(exclude, selected.model)) throw unavailable(explicit)
      return selected
    }
    const rotate = this.c.routing.modelRotation === "round-robin"
    for (const tier of order(this.c, desired)) {
      if (sameTier && tier !== desired) continue
      const configured = this.c.models[tier]
      const candidates = configured.filter(
        (m) => available.includes(m) && !includesModel(exclude, m),
      )
      if (!candidates.length) continue
      const key = `${scope}\0${tier}`
      const previousModel = this.last.get(key)
      let candidatesInOrder = candidates
      if (rotate && previousModel) {
        const previous = configured.indexOf(previousModel)
        if (previous >= 0) {
          const rotated = [
            ...configured.slice(previous + 1),
            ...configured.slice(0, previous + 1),
          ]
          candidatesInOrder = rotated.filter((m) => candidates.includes(m))
        }
        const different = candidatesInOrder.filter(
          (m) => !sameModel(m, previousModel),
        )
        if (different.length) candidatesInOrder = different
      }
      const model = candidatesInOrder[0]
      return { tier, model, previousModel }
    }
    throw unavailable()
  }

  revalidate(
    available: readonly string[],
    selected: Pick<ModelSelection, "tier" | "model">,
    scope: string,
    explicit: boolean,
  ) {
    if (available.includes(selected.model)) return selected
    return this.select(available, selected.tier, {
      scope,
      explicit: explicit ? selected.model : undefined,
      exclude: explicit ? [] : [selected.model],
    })
  }
}
