// Pure eco-report builder for the `co2_report` tool. The server plugin
// fetches the session's full message history from the host and hands it
// here, so the report and the sidebar always agree (same history, same
// math) and the numbers survive OpenCode restarts and resumed sessions.
//
// Since the V2 port (plugins/footprint/) this module also builds all-time
// (cross-session) totals from the host's session list, and reconciles the
// message-derived token breakdown against each session's authoritative
// aggregate.
import {
  addModelTokens,
  aggregateTokensByModel,
  billableTokens,
  classifyModel,
  computeEquivalents,
  computeModelEnergyBreakdown,
  countAssistantMessages,
  emptyModelTokens,
  ENERGY_PER_TOKEN_KWH,
  getEcoGrade,
  impactBar,
  PUE,
  providerByModelOf,
  providerIDOf,
  safeNumber,
  sumEnergyKwh,
  sumModelTokens,
  type ModelEnergyBreakdown,
  type ModelTokens,
  type UsageMessage,
} from "./co2-core.ts"

export interface SessionStats {
  tokensByModel: ReadonlyMap<string, ModelTokens>
  // Maps each model seen in the message history to the provider that served
  // it, so the per-model breakdown can be grouped by provider.
  providerByModel: ReadonlyMap<string, string>
  costUsd: number // USD reported by the provider
  messages: number // assistant messages
  providers: readonly string[]
  durationMinutes: number // first message created -> last message activity
}

function messageTimes(message: UsageMessage): number[] {
  return [safeNumber(message.time?.created), safeNumber(message.time?.completed)].filter((t) => t > 0)
}

// Session-level aggregate as returned by the host's `session.get` (Session.Info):
// token totals and cost that survive compaction, unlike the active context
// message list (which only contains messages after the last compaction).
export interface SessionAggregate {
  modelID?: string
  providerID?: string
  costUsd?: number
  tokens?: ModelTokens
  created?: number
  updated?: number
}

// Per-provider slice of the session report's energy breakdown: the per-model
// breakdown grouped by the provider that served each model (providerByModelOf).
// Models whose provider is unknown roll up under "unknown".
export interface ProviderEnergyBreakdown {
  providerID: string
  tokens: number
  energyKwh: number
}

export function computeProviderEnergyBreakdown(
  tokensByModel: ReadonlyMap<string, ModelTokens>,
  providerByModel: ReadonlyMap<string, string>,
): ProviderEnergyBreakdown[] {
  const byProvider = new Map<string, ProviderEnergyBreakdown>()
  for (const b of computeModelEnergyBreakdown(tokensByModel)) {
    const providerID = providerByModel.get(b.modelID) ?? "unknown"
    const entry = byProvider.get(providerID) ?? { providerID, tokens: 0, energyKwh: 0 }
    entry.tokens += b.tokens
    entry.energyKwh += b.energyKwh
    byProvider.set(providerID, entry)
  }
  return [...byProvider.values()].sort((a, b) => b.energyKwh - a.energyKwh)
}

type TokenType = keyof ModelTokens

const TOKEN_TYPES: readonly TokenType[] = ["input", "output", "reasoning", "cacheRead", "cacheWrite"]

// All-time (cross-session) footprint summed from the host's session list. Each
// session's aggregate tokens are billed at its own model's energy factor, the
// same way the session report bills messages, so mixed-model histories sum
// correctly instead of billing every token at one dominant model.
export interface AllTimeTotals {
  sessions: number
  costUsd: number
  tokens: ModelTokens
  totalTokens: number
  energyKwh: number
  co2Grams: number
  firstAt: number | undefined // epoch ms of the oldest session
  latestAt: number | undefined // epoch ms of the newest session
  // Sessions grouped by the provider that served them (unknown when the
  // session list omits it). Per-entry totals sum back up to the top-level ones.
  byProvider: AllTimeProviderBreakdown[]
}

// Per-provider slice of the all-time totals: how many sessions each provider
// served, the billable tokens and energy of those sessions, and their API cost.
export interface AllTimeProviderBreakdown {
  providerID: string
  sessions: number
  tokens: number
  energyKwh: number
  costUsd: number
}

export function buildAllTimeTotals(
  aggregates: readonly (SessionAggregate | null | undefined)[],
  gridIntensityGco2PerKwh: number,
): AllTimeTotals {
  const byModel = new Map<string, ModelTokens>()
  const byProvider = new Map<string, AllTimeProviderBreakdown>()
  let costUsd = 0
  let firstAt: number | undefined
  let latestAt: number | undefined
  let sessions = 0
  for (const agg of aggregates) {
    if (!agg) continue
    sessions++
    const providerID = agg.providerID ?? "unknown"
    const provider = byProvider.get(providerID) ?? {
      providerID,
      sessions: 0,
      tokens: 0,
      energyKwh: 0,
      costUsd: 0,
    }
    provider.sessions++
    if (typeof agg.costUsd === "number") {
      costUsd += agg.costUsd
      provider.costUsd += agg.costUsd
    }
    if (isCompleteTokens(agg.tokens)) {
      const modelID = agg.modelID ?? "unknown"
      byModel.set(modelID, addModelTokens(byModel.get(modelID) ?? emptyModelTokens(), agg.tokens))
      const bill = billableTokens(agg.tokens)
      provider.tokens += bill
      provider.energyKwh += bill * ENERGY_PER_TOKEN_KWH[classifyModel(modelID)] * PUE
    }
    byProvider.set(providerID, provider)
    if (agg.created) {
      if (firstAt === undefined || agg.created < firstAt) firstAt = agg.created
    }
    if (agg.updated) {
      if (latestAt === undefined || agg.updated > latestAt) latestAt = agg.updated
    }
  }
  const breakdown = computeModelEnergyBreakdown(byModel)
  const energyKwh = sumEnergyKwh(breakdown)
  const tokens = sumModelTokens(byModel)
  const totalTokens = breakdown.reduce((sum, b) => sum + b.tokens, 0)
  return {
    sessions,
    costUsd,
    tokens,
    totalTokens,
    energyKwh,
    co2Grams: energyKwh * gridIntensityGco2PerKwh,
    firstAt,
    latestAt,
    byProvider: [...byProvider.values()].sort((a, b) => b.energyKwh - a.energyKwh),
  }
}

export function formatAllTimeTotals(totals: AllTimeTotals, gridIntensityGco2PerKwh: number, now: number): string {
  const firstText =
    totals.firstAt !== undefined
      ? new Date(totals.firstAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })
      : "n/a"
  const lastText =
    totals.latestAt !== undefined
      ? new Date(totals.latestAt).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })
      : "n/a"
  const days =
    totals.firstAt !== undefined ? Math.max(0, (now - totals.firstAt) / 86_400_000).toFixed(1) : "n/a"
  const t = totals.tokens
  const providerBreakdownLines =
    totals.byProvider.length > 0
      ? totals.byProvider
          .map(
            (p) =>
              `| ${p.providerID} | ${p.sessions} | ${p.tokens.toLocaleString("en-US")} | ${(p.energyKwh * 1000).toFixed(1)} Wh | ${(p.energyKwh * gridIntensityGco2PerKwh).toFixed(1)} g | $${p.costUsd.toFixed(2)} |`,
          )
          .join("\n")
      : "| None recorded | 0 | 0 | 0.0 Wh | 0.0 g | $0.00 |"
  return [
    `## Eco Report | All-Time Footprint (all sessions)`,
    ``,
    `> **Total across ${totals.sessions} sessions** since ${firstText}.`,
    ``,
    `| Metric | Value |`,
    `|---|---|`,
    `| Sessions | ${totals.sessions} |`,
    `| Period | ${firstText} → ${lastText} (${days} days) |`,
    `| Total tokens | ${totals.totalTokens.toLocaleString("en-US")} |`,
    `| Energy consumed | ${(totals.energyKwh * 1000).toLocaleString("en-US")} Wh (${totals.energyKwh.toLocaleString("en-US")} kWh) |`,
    `| **CO2 emitted** | **${totals.co2Grams.toLocaleString("en-US", { maximumFractionDigits: 0 })} g (${(
      totals.co2Grams / 1000
    ).toLocaleString("en-US", { maximumFractionDigits: 2 })} kg) CO2e** |`,
    `| API cost | $${totals.costUsd.toFixed(2)} |`,
    ``,
    `| Token type | Count |`,
    `|---|---|`,
    `| Input | ${t.input.toLocaleString("en-US")} |`,
    `| Output | ${t.output.toLocaleString("en-US")} |`,
    `| Reasoning | ${t.reasoning.toLocaleString("en-US")} |`,
    `| Cache read | ${t.cacheRead.toLocaleString("en-US")} |`,
    `| Cache write | ${t.cacheWrite.toLocaleString("en-US")} |`,
    ``,
    `### Per-Provider Breakdown`,
    ``,
    `| Provider | Sessions | Tokens | Energy | CO2 | API cost |`,
    `|---|---|---|---|---|---|`,
    providerBreakdownLines,
    ``,
    `> Grid intensity: **${gridIntensityGco2PerKwh} gCO2/kWh** (configure via \`OPENCODE_CO2_GRID_INTENSITY\`).`,
  ].join("\n")
}

function isCompleteTokens(tokens: Partial<ModelTokens> | undefined): tokens is ModelTokens {
  return !!tokens && TOKEN_TYPES.every((t) => typeof tokens[t] === "number")
}

// Normalizes the host's Session.Info.tokens (TokenUsage.Info: nested `cache`
// object) into the flat ModelTokens shape, or returns undefined if absent.
export function normalizeAggregateTokens(tokens: unknown): ModelTokens | undefined {
  if (!tokens || typeof tokens !== "object") return undefined
  const t = tokens as { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } }
  const flat: ModelTokens = {
    input: safeNumber(t.input),
    output: safeNumber(t.output),
    reasoning: safeNumber(t.reasoning),
    cacheRead: safeNumber(t.cache?.read),
    cacheWrite: safeNumber(t.cache?.write),
  }
  return isCompleteTokens(flat) ? flat : undefined
}

// Scales the message-derived per-model breakdown up to the session aggregate
// (the authoritative totals). Each token type is scaled independently using
// the message list's per-type proportions, so a truncated (compacted) context
// still produces a plausible full-session breakdown. When the context has no
// assistant messages, all aggregate tokens are attributed to the session model.
export function reconcileTokensByModel(
  messageBreakdown: ReadonlyMap<string, ModelTokens>,
  aggregate: ModelTokens,
  sessionModelID: string | undefined,
): Map<string, ModelTokens> {
  const messageTotal = sumModelTokens(messageBreakdown)
  if (messageBreakdown.size === 0) {
    return new Map([[sessionModelID ?? "unknown", { ...aggregate }]])
  }
  const scale = new Map<TokenType, number>()
  for (const type of TOKEN_TYPES) {
    const base = messageTotal[type]
    scale.set(type, base > 0 ? aggregate[type] / base : 1)
  }
  return new Map(
    [...messageBreakdown.entries()].map(([modelID, tokens]) => {
      const scaled = { ...tokens }
      for (const type of TOKEN_TYPES) {
        scaled[type] = Math.round(scaled[type] * (scale.get(type) ?? 1))
      }
      return [modelID, scaled]
    }),
  )
}

export function buildSessionStats(
  messages: readonly (UsageMessage | null | undefined)[],
  aggregate?: SessionAggregate | null,
): SessionStats {
  const present = messages.filter((m): m is UsageMessage => m != null)
  const assistant = present.filter((m) => m.role === "assistant" || m.type === "assistant")
  const times = present.flatMap(messageTimes)

  // Duration: prefer the session aggregate's time span (survives compaction).
  let durationMs = times.length > 0 ? Math.max(...times) - Math.min(...times) : 0
  if (aggregate?.created && aggregate?.updated) {
    const spanMs = aggregate.updated - aggregate.created
    if (spanMs > durationMs) durationMs = spanMs
  }

  let tokensByModel = aggregateTokensByModel(present)
  const providerByModel = providerByModelOf(present)
  if (isCompleteTokens(aggregate?.tokens)) {
    tokensByModel = reconcileTokensByModel(tokensByModel, aggregate.tokens, aggregate.modelID)
    // The message list can be truncated after compaction; keep the session's
    // own model/provider if it is not among the messages so the aggregate
    // fallback attribution does not get lost under "unknown".
    if (aggregate?.modelID && aggregate?.providerID && !providerByModel.has(aggregate.modelID)) {
      providerByModel.set(aggregate.modelID, aggregate.providerID)
    }
  }

  return {
    tokensByModel,
    providerByModel,
    costUsd:
      aggregate?.costUsd != null
        ? safeNumber(aggregate.costUsd)
        : assistant.reduce((sum, m) => sum + safeNumber(m.cost), 0),
    messages: countAssistantMessages(present),
    providers: [...new Set(assistant.flatMap((m) => (providerIDOf(m) ? [providerIDOf(m) as string] : [])))],
    durationMinutes: durationMs / 60_000,
  }
}

export interface ReportData {
  grade: string
  label: string
  tip: string
  durationMinutes: number
  messages: number
  totalTokens: number
  costUsd: number
  energyKwh: number
  co2Grams: number
  co2PerMessageGrams: number
  gridIntensityGco2PerKwh: number
  breakdown: ModelEnergyBreakdown[]
  providerBreakdown: ProviderEnergyBreakdown[]
  tokensByType: ModelTokens
  providers: string[]
}

// Raw-data report, also the `export: "json"` contract: numbers stay
// unformatted (no toFixed/locale strings), callers format as they see fit.
export function buildReportData(stats: SessionStats, gridIntensityGco2PerKwh: number): ReportData {
  const breakdown = computeModelEnergyBreakdown(stats.tokensByModel)
  const energyKwh = sumEnergyKwh(breakdown)
  const co2Grams = energyKwh * gridIntensityGco2PerKwh
  const grade = getEcoGrade(co2Grams, stats.messages)
  return {
    grade: grade.grade,
    label: grade.label,
    tip: grade.tip,
    durationMinutes: stats.durationMinutes,
    messages: stats.messages,
    totalTokens: breakdown.reduce((sum, b) => sum + b.tokens, 0),
    costUsd: stats.costUsd,
    energyKwh,
    co2Grams,
    co2PerMessageGrams: stats.messages > 0 ? co2Grams / stats.messages : 0,
    gridIntensityGco2PerKwh,
    breakdown,
    providerBreakdown: computeProviderEnergyBreakdown(stats.tokensByModel, stats.providerByModel),
    tokensByType: [...stats.tokensByModel.values()].reduce(addModelTokens, emptyModelTokens()),
    providers: [...stats.providers],
  }
}

export function formatReport(data: ReportData): string {
  const level = getEcoGrade(data.co2Grams, data.messages).level
  const eq = computeEquivalents(data.co2Grams, data.energyKwh)
  const t = data.tokensByType

  const breakdownLines =
    data.breakdown.length > 0
      ? data.breakdown
          .map((b) => `| ${b.modelID} | ${b.tokens.toLocaleString("en-US")} | ${(b.energyKwh * 1000).toFixed(4)} Wh |`)
          .join("\n")
      : "| None recorded | 0 | 0.0000 Wh |"
  const providerBreakdownLines =
    data.providerBreakdown.length > 0
      ? data.providerBreakdown
          .map(
            (p) =>
              `| ${p.providerID} | ${p.tokens.toLocaleString("en-US")} | ${(p.energyKwh * 1000).toFixed(4)} Wh | ${(p.energyKwh * data.gridIntensityGco2PerKwh).toFixed(4)} g |`,
          )
          .join("\n")
      : "| None recorded | 0 | 0.0000 Wh | 0.0000 g |"
  const providerLines = data.providers.length > 0 ? data.providers.map((p) => `- ${p}`).join("\n") : "- None recorded"

  return [
    `## Eco Report | Your Coding Carbon Footprint`,
    ``,
    `> **Session Grade: ${data.grade}** -- ${data.label}`,
    `> Impact: \`${impactBar(level)}\``,
    ``,
    `---`,
    ``,
    `### Session Overview`,
    ``,
    `| Metric | Value |`,
    `|---|---|`,
    `| Duration | ${data.durationMinutes.toFixed(1)} min |`,
    `| Messages | ${data.messages} |`,
    `| Total tokens | ${data.totalTokens.toLocaleString("en-US")} |`,
    `| API cost | $${data.costUsd.toFixed(6)} |`,
    ``,
    `### Per-Model Breakdown`,
    ``,
    `| Model | Tokens | Energy |`,
    `|---|---|---|`,
    breakdownLines,
    ``,
    `### Per-Provider Breakdown`,
    ``,
    `| Provider | Tokens | Energy | CO2 |`,
    `|---|---|---|---|`,
    providerBreakdownLines,
    ``,
    `### Carbon Footprint`,
    ``,
    `| Metric | Value |`,
    `|---|---|`,
    `| Energy consumed | ${(data.energyKwh * 1000).toFixed(4)} Wh |`,
    `| **CO2 emitted** | **${data.co2Grams.toFixed(4)} g** |`,
    `| CO2 per message | ${data.co2PerMessageGrams.toFixed(4)} g |`,
    `| Grid intensity | ${data.gridIntensityGco2PerKwh} gCO2/kWh |`,
    ``,
    `### Real-World Equivalents`,
    ``,
    `Your session's footprint is roughly equal to:`,
    ``,
    `| Equivalent | Amount |`,
    `|---|---|`,
    `| Google searches | ~${eq.googleSearches.toFixed(1)} |`,
    `| Seconds of video streaming | ~${eq.videoStreamSeconds.toFixed(1)} |`,
    `| Smartphone charges | ~${eq.phoneCharges.toFixed(3)} |`,
    `| Minutes of a 10W LED bulb | ~${eq.ledBulbMinutes.toFixed(1)} |`,
    `| km driven (EU avg car) | ~${eq.kmDriven.toFixed(5)} |`,
    ``,
    `### Token Breakdown`,
    ``,
    `| Type | Count |`,
    `|---|---|`,
    `| Input | ${t.input.toLocaleString("en-US")} |`,
    `| Output | ${t.output.toLocaleString("en-US")} |`,
    `| Reasoning | ${t.reasoning.toLocaleString("en-US")} |`,
    `| Cache read | ${t.cacheRead.toLocaleString("en-US")} |`,
    `| Cache write | ${t.cacheWrite.toLocaleString("en-US")} |`,
    ``,
    `### Providers`,
    ``,
    providerLines,
    ``,
    `---`,
    ``,
    `> **Tip:** ${data.tip}`,
    ``,
    "*Estimates based on Luccioni et al. (2023). Actual values vary by hardware, data center, and region. " +
      "Configure grid intensity with `OPENCODE_CO2_GRID_INTENSITY` env var.*",
  ].join("\n")
}
