import { test } from "node:test"
import assert from "node:assert/strict"
import { access, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { PluginInput, ToolContext } from "@opencode-ai/plugin"
import co2TrackerPlugin from "./plugins/co2-tracker.ts"
import {
  aggregateTokensByModel,
  classifyModel,
  computeEquivalents,
  computeModelEnergyBreakdown,
  getEcoGrade,
  getGridIntensity,
  PUE,
  providerByModelOf,
  providerIDOf,
  sumEnergyKwh,
  sumModelTokens,
  summarizeLifetime,
  upsertLifetimeSession,
  type LifetimeSessions,
  type ModelTokens,
  type UsageMessage,
} from "./plugins/lib/co2-core.ts"
import {
  buildAllTimeTotals,
  buildReportData,
  buildSessionStats,
  computeProviderEnergyBreakdown,
  formatAllTimeTotals,
  formatReport,
  normalizeAggregateTokens,
  reconcileTokensByModel,
  type SessionAggregate,
} from "./plugins/lib/co2-report.ts"
import {
  computeSessionCo2,
  formatLifetimeLine,
  formatSessionLine,
  formatTotalLine,
  normalizeTotalSummary,
} from "./plugins/lib/co2-sidebar-logic.ts"
import { ALL_TIME_RPC_ID, FootprintRpc } from "./plugins/lib/co2-rpc.ts"

// ---------------------------------------------------------------------------
// classifyModel
// ---------------------------------------------------------------------------

test("classifyModel: exact matches", () => {
  assert.equal(classifyModel("claude-haiku-4-5"), "small")
  assert.equal(classifyModel("claude-sonnet-4-5"), "medium")
  assert.equal(classifyModel("claude-opus-4"), "large")
})

test("classifyModel: fuzzy substring matches", () => {
  assert.equal(classifyModel("some-mini-model"), "small")
  assert.equal(classifyModel("some-nano-variant"), "small")
  assert.equal(classifyModel("gemini-flash-experimental"), "small")
  assert.equal(classifyModel("weird-opus-clone"), "large")
  assert.equal(classifyModel("acme-o3-preview"), "large")
  // Fuzzy "mini" substring wins over the fuzzy "o3" check, for models not
  // already covered by an exact MODEL_SIZE entry.
  assert.equal(classifyModel("acme-o3-mini-preview"), "small")
})

test("classifyModel: 'mini' inside 'gemini' is not a small-model marker", () => {
  assert.equal(classifyModel("gemini-3-pro-preview"), "medium")
  assert.equal(classifyModel("gemini-2.5-pro-preview-06-05"), "medium")
  assert.equal(classifyModel("google/gemini-2.5-pro"), "medium")
  assert.equal(classifyModel("gemini-2.5-flash-lite"), "small")
  assert.equal(classifyModel("gemini-3-flash-preview"), "small")
})

test("classifyModel: current Claude and GPT-5 ids, bare or provider-prefixed", () => {
  assert.equal(classifyModel("claude-opus-4-5"), "large")
  assert.equal(classifyModel("claude-opus-4-1-20250805"), "large")
  assert.equal(classifyModel("anthropic/claude-sonnet-4-5"), "medium")
  assert.equal(classifyModel("claude-haiku-4-5-20251001"), "small")
  assert.equal(classifyModel("anthropic.claude-opus-4-5-20251101-v1:0"), "large")
  assert.equal(classifyModel("gpt-5"), "medium")
  assert.equal(classifyModel("openai/gpt-5-mini"), "small")
  assert.equal(classifyModel("gpt-5-nano"), "small")
  assert.equal(classifyModel("openai/o3-mini"), "medium")
  assert.equal(classifyModel("Claude-Opus-4"), "large")
})

test("classifyModel: markers match whole segments, not substrings", () => {
  assert.equal(classifyModel("minimax-m2"), "medium")
  assert.equal(classifyModel("pro3-model"), "medium")
})

test("classifyModel: exact MODEL_SIZE entries win over fuzzy matching", () => {
  // "o3-mini" is an exact MODEL_SIZE entry (medium), even though it also
  // contains the fuzzy "mini" substring that would otherwise mean small.
  assert.equal(classifyModel("o3-mini"), "medium")
})

test("classifyModel: exception entries also match suffixed variants", () => {
  assert.equal(classifyModel("o3-mini-2025-01-31"), "medium")
  assert.equal(classifyModel("o4-mini-high"), "medium")
  assert.equal(classifyModel("openai/o4-mini-2025-04-16"), "medium")
})

test("classifyModel: unknown model defaults to medium", () => {
  assert.equal(classifyModel("totally-unknown-model-xyz"), "medium")
})

// ---------------------------------------------------------------------------
// getEcoGrade boundaries
// ---------------------------------------------------------------------------

test("getEcoGrade: boundary values map to the correct grade", () => {
  assert.equal(getEcoGrade(0.1, 1).grade, "A+")
  assert.equal(getEcoGrade(0.100001, 1).grade, "A")
  assert.equal(getEcoGrade(0.3, 1).grade, "A")
  assert.equal(getEcoGrade(0.8, 1).grade, "B")
  assert.equal(getEcoGrade(1.5, 1).grade, "B-")
  assert.equal(getEcoGrade(3.0, 1).grade, "C")
  assert.equal(getEcoGrade(6.0, 1).grade, "D")
  assert.equal(getEcoGrade(6.000001, 1).grade, "F")
  assert.equal(getEcoGrade(1_000_000, 1).grade, "F")
})

test("getEcoGrade: zero messages does not divide by zero", () => {
  const grade = getEcoGrade(5, 0)
  assert.equal(grade.grade, "A+") // perMsg falls back to 0
})

// ---------------------------------------------------------------------------
// Per-model energy summation
// ---------------------------------------------------------------------------

test("computeModelEnergyBreakdown + sumEnergyKwh: weighted total across models", () => {
  const tokensByModel = new Map<string, ModelTokens>([
    [
      "claude-haiku-4-5", // small: 0.0000003 kWh/token
      { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    ],
    [
      "claude-opus-4", // large: 0.000003 kWh/token
      { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    ],
  ])

  const breakdown = computeModelEnergyBreakdown(tokensByModel)
  assert.equal(breakdown.length, 2)

  const haiku = breakdown.find((b) => b.modelID === "claude-haiku-4-5")!
  const opus = breakdown.find((b) => b.modelID === "claude-opus-4")!
  assert.equal(haiku.tokens, 1000)
  assert.equal(opus.tokens, 1000)

  const expectedHaikuEnergy = 1000 * 0.0000003 * PUE
  const expectedOpusEnergy = 1000 * 0.000003 * PUE
  assert.ok(Math.abs(haiku.energyKwh - expectedHaikuEnergy) < 1e-12)
  assert.ok(Math.abs(opus.energyKwh - expectedOpusEnergy) < 1e-12)

  const total = sumEnergyKwh(breakdown)
  const expectedTotal = expectedHaikuEnergy + expectedOpusEnergy
  assert.ok(Math.abs(total - expectedTotal) < 1e-12)
  // A large model must contribute far more per token than a small one.
  assert.ok(opus.energyKwh > haiku.energyKwh * 5)
})

test("computeModelEnergyBreakdown: includes cache read/write tokens", () => {
  const tokensByModel = new Map<string, ModelTokens>([
    [
      "claude-sonnet-4-5", // medium: 0.000001 kWh/token
      { input: 0, output: 0, reasoning: 0, cacheRead: 500, cacheWrite: 500 },
    ],
  ])
  const [entry] = computeModelEnergyBreakdown(tokensByModel)
  assert.equal(entry.tokens, 1000)
  const expected = 1000 * 0.000001 * PUE
  assert.ok(Math.abs(entry.energyKwh - expected) < 1e-12)
})

test("computeModelEnergyBreakdown: empty map yields zero energy, no NaN", () => {
  const breakdown = computeModelEnergyBreakdown(new Map())
  assert.equal(breakdown.length, 0)
  const total = sumEnergyKwh(breakdown)
  assert.equal(total, 0)
  assert.ok(!Number.isNaN(total))
})

// ---------------------------------------------------------------------------
// Lifetime totals reducer (upsertLifetimeSession / summarizeLifetime)
// ---------------------------------------------------------------------------

test("upsertLifetimeSession: adds a new session entry", () => {
  const sessions = upsertLifetimeSession({}, "s1", { grams: 5, kwh: 0.01 })
  assert.deepEqual(sessions, { s1: { grams: 5, kwh: 0.01 } })
})

test("upsertLifetimeSession: overwrites (not adds to) an existing session's entry", () => {
  const sessions: LifetimeSessions = { s1: { grams: 5, kwh: 0.01 } }
  const updated = upsertLifetimeSession(sessions, "s1", { grams: 9, kwh: 0.02 })
  assert.deepEqual(updated, { s1: { grams: 9, kwh: 0.02 } })
  // Original object is untouched (pure function).
  assert.deepEqual(sessions, { s1: { grams: 5, kwh: 0.01 } })
})

test("upsertLifetimeSession: repeated upserts of the same running total are idempotent", () => {
  let sessions: LifetimeSessions = {}
  sessions = upsertLifetimeSession(sessions, "s1", { grams: 3, kwh: 0.001 })
  sessions = upsertLifetimeSession(sessions, "s1", { grams: 3, kwh: 0.001 })
  sessions = upsertLifetimeSession(sessions, "s1", { grams: 3, kwh: 0.001 })
  assert.deepEqual(summarizeLifetime(sessions), { grams: 3, kwh: 0.001, sessions: 1 })
})

test("summarizeLifetime: sums grams/kwh across sessions and counts them", () => {
  const sessions: LifetimeSessions = {
    s1: { grams: 5, kwh: 0.01 },
    s2: { grams: 2.5, kwh: 0.005 },
  }
  assert.deepEqual(summarizeLifetime(sessions), { grams: 7.5, kwh: 0.015, sessions: 2 })
})

test("summarizeLifetime: empty map yields all-zero summary, no NaN", () => {
  const summary = summarizeLifetime({})
  assert.deepEqual(summary, { grams: 0, kwh: 0, sessions: 0 })
})

test("summarizeLifetime: undefined input (storage not hydrated yet) yields all-zero summary", () => {
  // The sidebar's durable store signal can emit undefined before hydration;
  // the summary must degrade to zeros instead of throwing on Object.values.
  const summary = summarizeLifetime(undefined)
  assert.deepEqual(summary, { grams: 0, kwh: 0, sessions: 0 })
})

// ---------------------------------------------------------------------------
// Sidebar logic: aggregateTokensByModel / computeSessionCo2 / formatting
// ---------------------------------------------------------------------------

test("aggregateTokensByModel: sums tokens per model across assistant messages, ignores others", () => {
  const messages = [
    { role: "user", modelID: "claude-sonnet-4-5", tokens: { input: 999 } },
    {
      role: "assistant",
      modelID: "claude-sonnet-4-5",
      tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 10, write: 5 } },
    },
    {
      role: "assistant",
      modelID: "claude-sonnet-4-5",
      tokens: { input: 200, output: 25 },
    },
    {
      role: "assistant",
      modelID: "claude-haiku-4-5",
      tokens: { input: 1000 },
    },
  ]

  const byModel = aggregateTokensByModel(messages)
  assert.equal(byModel.size, 2)
  assert.deepEqual(byModel.get("claude-sonnet-4-5"), {
    input: 300,
    output: 75,
    reasoning: 0,
    cacheRead: 10,
    cacheWrite: 5,
  })
  assert.deepEqual(byModel.get("claude-haiku-4-5"), {
    input: 1000,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
})

test("aggregateTokensByModel: missing/malformed token fields default to 0, no NaN", () => {
  const messages = [
    { role: "assistant", modelID: "unknown-model" },
    { role: "assistant", tokens: { input: "not-a-number" } },
  ]
  const byModel = aggregateTokensByModel(messages)
  for (const tokens of byModel.values()) {
    for (const value of Object.values(tokens)) {
      assert.ok(!Number.isNaN(value))
    }
  }
})

test("computeSessionCo2: derives grade/energy/co2 for a session's messages", () => {
  const messages = [
    { role: "assistant", modelID: "claude-opus-4", tokens: { input: 2000, output: 1000 } },
  ]
  const summary = computeSessionCo2(messages, 400)
  assert.equal(summary.messages, 1)
  const expectedEnergyKwh = 3000 * 0.000003 * 1.1
  assert.ok(Math.abs(summary.energyKwh - expectedEnergyKwh) < 1e-12)
  assert.ok(Math.abs(summary.co2Grams - expectedEnergyKwh * 400) < 1e-9)
  assert.equal(summary.grade, getEcoGrade(summary.co2Grams, 1).grade)
})

test("computeSessionCo2: no assistant messages yields zero footprint, no NaN", () => {
  const summary = computeSessionCo2([], 400)
  assert.deepEqual(summary, { grade: "A+", co2Grams: 0, energyKwh: 0, messages: 0 })
})

test("formatSessionLine / formatLifetimeLine: render the expected one-line strings", () => {
  const line = formatSessionLine({ grade: "B", co2Grams: 1.234, energyKwh: 0.05678, messages: 3 })
  assert.equal(line, "B  1.23g CO2  0.0568 kWh")

  const lifetime = formatLifetimeLine({ grams: 42.05, kwh: 1.2, sessions: 7 })
  assert.equal(lifetime, "lifetime: 42.0 g")

  // Storage signal not hydrated yet: renders a placeholder instead of crashing.
  assert.equal(formatLifetimeLine(undefined), "lifetime: n/a")
})

test("formatTotalLine: renders the all-time total in g or kg with the session count", () => {
  assert.equal(formatTotalLine({ grams: 42.5, kwh: 1.2, sessions: 7 }), "total: 42.5 g (7 sessions)")
  assert.equal(formatTotalLine({ grams: 618.48, kwh: 0.0124, sessions: 1 }), "total: 618.5 g (1 session)")
  assert.equal(formatTotalLine({ grams: 17_297, kwh: 345.94, sessions: 52 }), "total: 17.3 kg (52 sessions)")
  assert.equal(formatTotalLine(undefined), "total: n/a")
})

test("normalizeTotalSummary: accepts well-formed RPC payloads and rejects malformed ones", () => {
  assert.deepEqual(normalizeTotalSummary({ grams: 12.5, kwh: 0.25, sessions: 3 }), {
    grams: 12.5,
    kwh: 0.25,
    sessions: 3,
  })
  assert.equal(normalizeTotalSummary(null), undefined)
  assert.equal(normalizeTotalSummary("12.5"), undefined)
  assert.equal(normalizeTotalSummary({ grams: "12.5", kwh: 0.25, sessions: 3 }), undefined)
  assert.equal(normalizeTotalSummary({ grams: Number.NaN, kwh: 0.25, sessions: 3 }), undefined)
  assert.equal(normalizeTotalSummary({ grams: 12.5, kwh: 0.25 }), undefined)
})

// ---------------------------------------------------------------------------
// Grid intensity and real-world equivalents
// ---------------------------------------------------------------------------

test("getGridIntensity: env override, rejects invalid values", () => {
  assert.equal(getGridIntensity({}), 400)
  assert.equal(getGridIntensity({ OPENCODE_CO2_GRID_INTENSITY: "50" }), 50)
  assert.equal(getGridIntensity({ OPENCODE_CO2_GRID_INTENSITY: "-3" }), 400)
  assert.equal(getGridIntensity({ OPENCODE_CO2_GRID_INTENSITY: "abc" }), 400)
  assert.equal(getGridIntensity({ OPENCODE_CO2_GRID_INTENSITY: "Infinity" }), 400)
})

test("computeEquivalents: LED bulb minutes depend on energy, not on grid intensity", () => {
  const energyKwh = 0.01 // 10 Wh = one hour of a 10W bulb
  const at400 = computeEquivalents(energyKwh * 400, energyKwh)
  const at50 = computeEquivalents(energyKwh * 50, energyKwh)
  assert.ok(Math.abs(at400.ledBulbMinutes - 60) < 1e-9)
  assert.ok(Math.abs(at50.ledBulbMinutes - 60) < 1e-9)
  // CO2-denominated equivalents do scale with the grid.
  assert.ok(Math.abs(at400.googleSearches / at50.googleSearches - 8) < 1e-9)
})

// ---------------------------------------------------------------------------
// Report building from the session's message history
// ---------------------------------------------------------------------------

const history: UsageMessage[] = [
  { role: "user", time: { created: 1_000_000 } },
  {
    role: "assistant",
    modelID: "claude-sonnet-4-5",
    providerID: "anthropic",
    cost: 0.02,
    tokens: { input: 8000, output: 2000, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_010_000, completed: 1_060_000 },
  },
  { role: "user", time: { created: 1_100_000 } },
  {
    role: "assistant",
    modelID: "claude-haiku-4-5",
    providerID: "anthropic",
    cost: 0.004,
    tokens: { input: 2000, output: 450, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_110_000, completed: 1_120_000 },
  },
  {
    role: "assistant",
    modelID: "gpt-5",
    providerID: "openai",
    cost: 0.01,
    tokens: { input: 1000, output: 500, reasoning: 500, cache: { read: 1000, write: 0 } },
    time: { created: 1_130_000 },
  },
]

test("buildSessionStats: per-model tokens, cost, providers and duration from history", () => {
  const stats = buildSessionStats(history)
  assert.equal(stats.messages, 3)
  assert.ok(Math.abs(stats.costUsd - 0.034) < 1e-12)
  assert.deepEqual(stats.providers, ["anthropic", "openai"])
  assert.deepEqual(
    [...stats.providerByModel.entries()].sort(),
    [
      ["claude-haiku-4-5", "anthropic"],
      ["claude-sonnet-4-5", "anthropic"],
      ["gpt-5", "openai"],
    ],
  )
  // First message created (1_000_000) to last activity (1_130_000).
  assert.ok(Math.abs(stats.durationMinutes - 130_000 / 60_000) < 1e-12)
  assert.deepEqual(stats.tokensByModel.get("gpt-5"), {
    input: 1000,
    output: 500,
    reasoning: 500,
    cacheRead: 1000,
    cacheWrite: 0,
  })
})

test("buildSessionStats: empty or malformed history yields zeros, no NaN", () => {
  const stats = buildSessionStats([null, undefined, { role: "assistant", cost: "x", time: { created: "y" } }])
  assert.equal(stats.messages, 1)
  assert.equal(stats.costUsd, 0)
  assert.equal(stats.durationMinutes, 0)
  assert.deepEqual(stats.providers, [])
})

test("buildReportData + formatReport: consistent numbers across JSON and markdown", () => {
  const data = buildReportData(buildSessionStats(history), 400)
  assert.equal(data.totalTokens, 15450)
  assert.deepEqual(data.tokensByType, { input: 11000, output: 2950, reasoning: 500, cacheRead: 1000, cacheWrite: 0 })
  // Per-provider breakdown groups the per-model lines and sums back to them.
  assert.equal(data.providerBreakdown.reduce((s, p) => s + p.tokens, 0), data.totalTokens)
  assert.ok(Math.abs(data.providerBreakdown.reduce((s, p) => s + p.energyKwh, 0) - data.energyKwh) < 1e-12)
  const anthropic = data.providerBreakdown.find((p) => p.providerID === "anthropic")!
  const openai = data.providerBreakdown.find((p) => p.providerID === "openai")!
  assert.equal(anthropic.tokens, 12_450) // sonnet 10,000 + haiku 2,450
  assert.equal(openai.tokens, 3_000)
  // Larger provider first: anthropic's medium+small energies beat openai's medium.
  assert.equal(data.providerBreakdown[0].providerID, "anthropic")
  const report = formatReport(data)
  assert.ok(report.includes(`**Session Grade: ${data.grade}**`))
  assert.ok(report.includes("| Total tokens | 15,450 |"))
  assert.ok(report.includes("| API cost | $0.034000 |"))
  assert.ok(report.includes(`| **CO2 emitted** | **${data.co2Grams.toFixed(4)} g** |`))
  assert.ok(report.includes("Your session's footprint is roughly equal to:"))
  assert.ok(report.includes("### Token Breakdown"))
  assert.ok(report.includes("- anthropic\n- openai"))
  assert.ok(report.includes("### Per-Provider Breakdown"))
  assert.ok(report.includes("| anthropic | 12,450 |"))
  assert.ok(report.includes("| openai | 3,000 |"))
})

// ---------------------------------------------------------------------------
// Per-provider breakdown (provider labels attached to the per-model energies)
// ---------------------------------------------------------------------------

test("computeProviderEnergyBreakdown: groups per-model energies by provider, largest energy first", () => {
  const tokensByModel = new Map<string, ModelTokens>([
    ["claude-haiku-4-5", { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }], // small
    ["claude-sonnet-4-5", { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }], // medium
    ["gpt-5", { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }], // medium
  ])
  const providerByModel = new Map<string, string>([
    ["claude-haiku-4-5", "anthropic"],
    ["claude-sonnet-4-5", "anthropic"],
    ["gpt-5", "openai"],
  ])
  const byProvider = computeProviderEnergyBreakdown(tokensByModel, providerByModel)
  assert.equal(byProvider.length, 2)
  const anthropic = byProvider.find((p) => p.providerID === "anthropic")!
  const openai = byProvider.find((p) => p.providerID === "openai")!
  assert.equal(anthropic.tokens, 2000)
  assert.equal(openai.tokens, 1000)
  assert.ok(Math.abs(anthropic.energyKwh - (1000 * 0.0000003 + 1000 * 0.000001) * PUE) < 1e-12)
  assert.ok(Math.abs(openai.energyKwh - 1000 * 0.000001 * PUE) < 1e-12)
  assert.equal(byProvider[0].providerID, "anthropic")
})

test("computeProviderEnergyBreakdown: models without a provider roll up under unknown", () => {
  const tokensByModel = new Map<string, ModelTokens>([
    ["mystery", { input: 500, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }],
  ])
  const byProvider = computeProviderEnergyBreakdown(tokensByModel, new Map())
  assert.equal(byProvider.length, 1)
  assert.equal(byProvider[0].providerID, "unknown")
  assert.equal(byProvider[0].tokens, 500)
})

test("computeProviderEnergyBreakdown: empty input yields no entries", () => {
  assert.deepEqual(computeProviderEnergyBreakdown(new Map(), new Map()), [])
})

// ---------------------------------------------------------------------------
// V2 message shape: the host SDK sends `type: "assistant"` + nested
// `model: { id, providerID }` for V2-authored sessions, alongside the legacy
// `role`/`modelID`/`providerID` shape. Both must drive the same math.
// ---------------------------------------------------------------------------

test("providerIDOf: V1 top-level and V2 nested model.providerID", () => {
  assert.equal(providerIDOf({ providerID: "anthropic" }), "anthropic")
  assert.equal(providerIDOf({ model: { providerID: "openai" } }), "openai")
  // V1 wins when both are present (message asserts its own provider).
  assert.equal(providerIDOf({ providerID: "anthropic", model: { providerID: "openai" } }), "anthropic")
  assert.equal(providerIDOf({}), undefined)
  assert.equal(providerIDOf({ model: {} }), undefined)
})

test("providerByModelOf: maps V1 and V2 model ids to their providers, last wins, provider-less skipped", () => {
  const byModel = providerByModelOf([
    { type: "user" },
    { type: "assistant", model: { id: "claude-opus-4", providerID: "anthropic" }, tokens: { input: 1 } },
    { role: "assistant", modelID: "gpt-5", providerID: "openai", tokens: { input: 1 } },
    { role: "assistant", modelID: "gpt-5", providerID: "azure-openai", tokens: { input: 1 } },
    { role: "assistant", modelID: "no-provider", tokens: { input: 1 } },
  ])
  assert.deepEqual([...byModel.entries()], [
    ["claude-opus-4", "anthropic"],
    ["gpt-5", "azure-openai"],
  ])
})

test("aggregateTokensByModel: V2 shape (type/model) aggregates like V1", () => {
  const messages = [
    { type: "user" },
    { type: "assistant", model: { id: "claude-sonnet-4-5" }, tokens: { input: 100, output: 50, cache: { read: 10, write: 5 } } },
    { type: "assistant", model: { id: "claude-sonnet-4-5" }, tokens: { input: 200, output: 25 } },
    { type: "assistant", model: { id: "claude-haiku-4-5" }, tokens: { input: 1000 } },
  ]
  const byModel = aggregateTokensByModel(messages)
  assert.equal(byModel.size, 2)
  assert.deepEqual(byModel.get("claude-sonnet-4-5"), {
    input: 300,
    output: 75,
    reasoning: 0,
    cacheRead: 10,
    cacheWrite: 5,
  })
  assert.deepEqual(byModel.get("claude-haiku-4-5"), {
    input: 1000,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
})

test("sumModelTokens: totals a per-model map into one ModelTokens", () => {
  const byModel = new Map<string, ModelTokens>([
    ["m1", { input: 10, output: 20, reasoning: 30, cacheRead: 40, cacheWrite: 50 }],
    ["m2", { input: 100, output: 200, reasoning: 300, cacheRead: 400, cacheWrite: 500 }],
  ])
  assert.deepEqual(sumModelTokens(byModel), {
    input: 110,
    output: 220,
    reasoning: 330,
    cacheRead: 440,
    cacheWrite: 550,
  })
})

test("sumModelTokens: empty map yields all-zero tokens", () => {
  assert.deepEqual(sumModelTokens(new Map()), {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
})

test("buildSessionStats: mixed V1/V2 shapes and per-model providers", () => {
  const stats = buildSessionStats([
    { type: "user" },
    { type: "assistant", model: { id: "claude-opus-4", providerID: "anthropic" }, cost: 0.05, tokens: { input: 2000, output: 1000 }, time: { created: 1_000, completed: 2_000 } },
    { role: "assistant", modelID: "gpt-5", providerID: "openai", cost: 0.02, tokens: { input: 500, output: 250 }, time: { created: 3_000 } },
  ])
  assert.equal(stats.messages, 2)
  assert.ok(Math.abs(stats.costUsd - 0.07) < 1e-12)
  assert.deepEqual(stats.providers, ["anthropic", "openai"])
  assert.equal(stats.providerByModel.get("claude-opus-4"), "anthropic")
  assert.equal(stats.providerByModel.get("gpt-5"), "openai")
  assert.deepEqual(stats.tokensByModel.get("claude-opus-4"), {
    input: 2000,
    output: 1000,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
  // Duration spans the V2 message's created/completed pair and the V1 message.
  assert.ok(Math.abs(stats.durationMinutes - (3_000 - 1_000) / 60_000) < 1e-12)
})

// ---------------------------------------------------------------------------
// Session aggregates (Session.Info): normalizeAggregateTokens / reconcile
// ---------------------------------------------------------------------------

test("normalizeAggregateTokens: flattens the nested cache shape", () => {
  assert.deepEqual(
    normalizeAggregateTokens({ input: 100, output: 50, reasoning: 0, cache: { read: 10, write: 5 } }),
    { input: 100, output: 50, reasoning: 0, cacheRead: 10, cacheWrite: 5 },
  )
})

test("normalizeAggregateTokens: partial/missing fields come back as zeros", () => {
  assert.deepEqual(normalizeAggregateTokens({ input: 10 }), {
    input: 10,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
})

test("normalizeAggregateTokens: non-object or missing input is undefined", () => {
  assert.equal(normalizeAggregateTokens(undefined), undefined)
  assert.equal(normalizeAggregateTokens(null), undefined)
  assert.equal(normalizeAggregateTokens("tokens"), undefined)
})

test("reconcileTokensByModel: scales each token type by the message-list proportions", () => {
  const messageBreakdown = new Map<string, ModelTokens>([
    ["claude-sonnet-4-5", { input: 100, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0 }],
    ["claude-haiku-4-5", { input: 100, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0 }],
  ])
  const aggregate: ModelTokens = { input: 600, output: 300, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  const reconciled = reconcileTokensByModel(messageBreakdown, aggregate, "claude-sonnet-4-5")
  // input: message total 200 -> aggregate 600 (3x); output: 100 -> 300 (3x)
  assert.deepEqual(reconciled.get("claude-sonnet-4-5"), {
    input: 300,
    output: 150,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
  assert.deepEqual(reconciled.get("claude-haiku-4-5"), {
    input: 300,
    output: 150,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
})

test("reconcileTokensByModel: token type absent from the message list keeps its message count", () => {
  const messageBreakdown = new Map<string, ModelTokens>([
    ["claude-sonnet-4-5", { input: 100, output: 0, reasoning: 10, cacheRead: 0, cacheWrite: 0 }],
  ])
  const aggregate: ModelTokens = { input: 500, output: 999, reasoning: 20, cacheRead: 0, cacheWrite: 0 }
  const reconciled = reconcileTokensByModel(messageBreakdown, aggregate, "claude-sonnet-4-5")
  // output has no message tokens -> scale 1 -> stays at 0; input 5x, reasoning 2x.
  assert.deepEqual(reconciled.get("claude-sonnet-4-5"), {
    input: 500,
    output: 0,
    reasoning: 20,
    cacheRead: 0,
    cacheWrite: 0,
  })
})

test("reconcileTokensByModel: empty message breakdown bills the aggregate to the session model", () => {
  const aggregate: ModelTokens = { input: 500, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  const reconciled = reconcileTokensByModel(new Map(), aggregate, "gpt-5")
  assert.equal(reconciled.size, 1)
  assert.deepEqual(reconciled.get("gpt-5"), aggregate)
})

test("reconcileTokensByModel: unknown session model falls back to 'unknown'", () => {
  const aggregate: ModelTokens = { input: 1, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  const reconciled = reconcileTokensByModel(new Map(), aggregate, undefined)
  assert.deepEqual(reconciled.get("unknown"), aggregate)
})

test("buildSessionStats: with an aggregate, tokens are reconciled to the authoritative totals", () => {
  const aggregate: SessionAggregate = {
    modelID: "claude-sonnet-4-5",
    costUsd: 0.1,
    tokens: { input: 10_000, output: 2_000, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  }
  const stats = buildSessionStats(history, aggregate)
  const byModel = stats.tokensByModel
  // history message totals: sonnet 8000/2000, haiku 2000/450, gpt-5 1000/500+500 reasoning...
  // reconcile scales them to match the aggregate exactly.
  const messageSums = {
    input: 11_000,
    output: 2_950,
  }
  const scaled = byModel.get("claude-sonnet-4-5")!
  assert.ok(Math.abs(scaled.input - (8000 / messageSums.input) * 10_000) < 1)
  assert.equal(stats.costUsd, 0.1) // aggregate cost wins over per-message sum
})

test("buildSessionStats: aggregate provider fills a compacted session's missing provider", () => {
  // No assistant messages: the aggregate's tokens go to the session model and
  // its provider must surface in providerByModel (not "unknown").
  const stats = buildSessionStats([], {
    modelID: "claude-opus-4",
    providerID: "anthropic",
    tokens: { input: 500, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
  })
  assert.deepEqual([...stats.providerByModel.entries()], [["claude-opus-4", "anthropic"]])
  assert.deepEqual(stats.tokensByModel.get("claude-opus-4"), {
    input: 500,
    output: 100,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
})

// ---------------------------------------------------------------------------
// All-time (cross-session) totals
// ---------------------------------------------------------------------------

const allTimeAggregates: (SessionAggregate | null)[] = [
  {
    modelID: "claude-opus-4", // large
    providerID: "anthropic",
    costUsd: 0.5,
    tokens: { input: 1000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    created: 1_000,
    updated: 2_000,
  },
  {
    modelID: "claude-haiku-4-5", // small
    providerID: "anthropic",
    costUsd: 0.1,
    tokens: { input: 2000, output: 500, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    created: 3_000,
    updated: 4_000,
  },
  null,
]

test("buildAllTimeTotals: sums sessions, cost, tokens and bills each model at its own rate", () => {
  const totals = buildAllTimeTotals(allTimeAggregates, 400)
  assert.equal(totals.sessions, 2) // null entry skipped
  assert.ok(Math.abs(totals.costUsd - 0.6) < 1e-12)
  assert.deepEqual(totals.tokens, {
    input: 3000,
    output: 1000,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
  })
  assert.equal(totals.totalTokens, 4000)
  assert.equal(totals.firstAt, 1_000)
  assert.equal(totals.latestAt, 4_000)
  const opusKwh = 1500 * 0.000003 * PUE
  const haikuKwh = 2500 * 0.0000003 * PUE
  assert.ok(Math.abs(totals.energyKwh - (opusKwh + haikuKwh)) < 1e-12)
  assert.ok(Math.abs(totals.co2Grams - (opusKwh + haikuKwh) * 400) < 1e-9)
  // A large model's tokens must outweigh the small model's, per-token.
  assert.ok(opusKwh > haikuKwh)
  // Provider slice: both sessions belong to anthropic and sum back to the top.
  assert.equal(totals.byProvider.length, 1)
  const anthropic = totals.byProvider[0]
  assert.equal(anthropic.providerID, "anthropic")
  assert.equal(anthropic.sessions, 2)
  assert.equal(anthropic.tokens, 4000)
  assert.ok(Math.abs(anthropic.energyKwh - totals.energyKwh) < 1e-12)
  assert.ok(Math.abs(anthropic.costUsd - 0.6) < 1e-12)
})

test("buildAllTimeTotals: byProvider splits sessions across providers and sums back to totals", () => {
  const totals = buildAllTimeTotals(
    [
      {
        modelID: "claude-opus-4", // large
        providerID: "anthropic",
        costUsd: 1,
        tokens: { input: 1000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        created: 1_000,
        updated: 2_000,
      },
      {
        modelID: "gpt-5", // medium
        providerID: "openai",
        costUsd: 2,
        tokens: { input: 2000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
        created: 3_000,
        updated: 4_000,
      },
      {
        modelID: "gpt-5",
        providerID: "openai",
        tokens: { input: 3000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 400 },
      },
      null, // skipped entirely (not a provider)
    ],
    400,
  )
  assert.equal(totals.sessions, 3)
  const byProvider = new Map(totals.byProvider.map((p) => [p.providerID, p]))
  const anthropic = byProvider.get("anthropic")!
  const openai = byProvider.get("openai")!
  assert.equal(anthropic.sessions, 1)
  assert.equal(openai.sessions, 2)
  assert.equal(anthropic.tokens, 1000)
  assert.equal(openai.tokens, 5400) // 2000 + (3000 + 400)
  assert.ok(Math.abs(anthropic.costUsd - 1) < 1e-12)
  assert.ok(Math.abs(openai.costUsd - 2) < 1e-12)
  // Both openai sessions bill at gpt-5's (medium) rate.
  assert.ok(Math.abs(openai.energyKwh - 5400 * 0.000001 * PUE) < 1e-12)
  // The provider slices sum back to the top-level totals.
  assert.ok(Math.abs(totals.energyKwh - (anthropic.energyKwh + openai.energyKwh)) < 1e-12)
  assert.ok(Math.abs(totals.costUsd - 3) < 1e-12)
  assert.equal(totals.totalTokens, anthropic.tokens + openai.tokens)
  // Sorted by energy: openai (2 medium sessions) leads anthropic (1 large).
  assert.equal(totals.byProvider[0].providerID, "openai")
})

test("buildAllTimeTotals: sessions without a provider roll up under unknown", () => {
  const totals = buildAllTimeTotals(
    [
      { modelID: "gpt-5", tokens: { input: 100, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 } },
    ],
    400,
  )
  assert.equal(totals.byProvider.length, 1)
  assert.equal(totals.byProvider[0].providerID, "unknown")
  assert.equal(totals.byProvider[0].tokens, 100)
  assert.equal(totals.byProvider[0].sessions, 1)
})

test("buildAllTimeTotals: empty input yields all-zero totals, no NaN", () => {
  const totals = buildAllTimeTotals([], 400)
  assert.equal(totals.sessions, 0)
  assert.equal(totals.totalTokens, 0)
  assert.equal(totals.energyKwh, 0)
  assert.equal(totals.co2Grams, 0)
  assert.equal(totals.firstAt, undefined)
  assert.equal(totals.latestAt, undefined)
  assert.deepEqual(totals.byProvider, [])
  assert.ok(!Number.isNaN(totals.co2Grams))
})

test("formatAllTimeTotals: renders the markdown section with en-US numbers", () => {
  const totals = buildAllTimeTotals(allTimeAggregates, 400)
  const text = formatAllTimeTotals(totals, 400, 5_000)
  assert.ok(text.includes("## Eco Report | All-Time Footprint (all sessions)"))
  assert.ok(text.includes("| Sessions | 2 |"))
  assert.ok(text.includes("| Total tokens | 4,000 |"))
  assert.ok(text.includes("| API cost | $0.60 |"))
  assert.ok(text.includes("| Input | 3,000 |"))
  assert.ok(text.includes("Grid intensity: **400 gCO2/kWh**"))
  assert.ok(text.includes("### Per-Provider Breakdown"))
  assert.ok(text.includes("| anthropic | 2 | 4,000 |"))
})

// ---------------------------------------------------------------------------
// Loader contract: OpenCode globs top-level plugins/*.{ts,js} and, unless a
// module default exports a V1 plugin object, calls every export as a plugin.
// ---------------------------------------------------------------------------

test("every top-level server plugin file exports only a V1 default { id, server }", async () => {
  const pluginsDir = path.join(import.meta.dirname, "plugins")
  const files = (await readdir(pluginsDir, { withFileTypes: true }))
    .filter((e) => e.isFile() && /\.(ts|js)$/.test(e.name))
    .map((e) => e.name)
  assert.ok(files.includes("co2-tracker.ts"))
  for (const file of files) {
    const mod: Record<string, unknown> = await import(pathToFileURL(path.join(pluginsDir, file)).href)
    assert.deepEqual(Object.keys(mod), ["default"], `${file} must export only a default`)
    const plugin = mod.default as Record<string, unknown>
    assert.equal(typeof plugin.id, "string", `${file} default export needs a string id`)
    assert.ok((plugin.id as string).trim().length > 0)
    assert.equal(typeof plugin.server, "function", `${file} default export needs server()`)
    assert.equal(plugin.tui, undefined, `${file} must not export both server() and tui()`)
  }
})

// ---------------------------------------------------------------------------
// V2 loader contract: OpenCode's V2 plugin discovery reads
// `plugins/<name>/index.ts` (server) and `plugins/<name>/tui.tsx` (TUI) as
// entrypoints. Node's type stripping does not transform JSX, so the .tsx
// shape is checked by importing (under bun) or statically (under node).
// ---------------------------------------------------------------------------

const isBun = typeof process.versions["bun"] === "string"

test("V2 server entrypoint: plugins/footprint/index.ts default is { id, setup }, no server()", async () => {
  const mod = await import("./plugins/footprint/index.ts")
  assert.deepEqual(Object.keys(mod), ["default"])
  const plugin = mod.default as unknown as Record<string, unknown>
  assert.equal(typeof plugin.id, "string")
  assert.ok((plugin.id as string).trim().length > 0)
  assert.equal(typeof plugin.setup, "function", "V2 server entrypoint needs setup()")
  assert.equal(plugin.server, undefined, "V2 entrypoint must not use the V1 server() shape")
  assert.equal(plugin.tui, undefined)
})

test("V2 server plugin registers the co2_report tool with session and all scopes", async () => {
  const mod = await import("./plugins/footprint/index.ts")
  const plugin = mod.default as unknown as {
    setup: (ctx: unknown) => Promise<unknown>
  }

  const added: Array<{ name: string; input: unknown; execute: (input: unknown, ctx: unknown) => Promise<unknown> }> = []
  const ctx = {
    location: { directory: "/unused" },
    session: {
      context: async () => history,
      get: async () => null,
      list: async () => ({ data: [] }),
    },
    tool: {
      transform: async (fn: (editor: { add: (tool: unknown) => void }) => unknown) =>
        fn({ add: (tool) => added.push(tool as (typeof added)[number]) }),
    },
  }
  await plugin.setup(ctx)

  assert.equal(added.length, 1)
  const tool = added[0]
  assert.equal(tool.name, "co2_report")
  const input = tool.input as { properties: Record<string, { enum?: string[] }> }
  assert.deepEqual(input.properties.scope?.enum, ["session", "all"])
  assert.deepEqual(input.properties.export?.enum, ["json", "markdown"])

  // Session scope reads the message history and builds the report.
  const output = (await tool.execute({}, { sessionID: "s1" })) as { content: string }
  assert.ok(typeof output.content === "string")
  assert.ok(output.content.includes("| Messages | 3 |"))

  // All scope over an empty session list yields the no-data notice.
  const allOutput = (await tool.execute({ scope: "all" }, { sessionID: "s1" })) as { content: string }
  assert.ok(allOutput.content.startsWith("No usage data recorded yet"))
})

test("V2 server plugin registers the allTimeTotal RPC used by the TUI sidebar", async () => {
  const mod = await import("./plugins/footprint/index.ts")
  const plugin = mod.default as unknown as {
    setup: (ctx: unknown) => Promise<(() => Promise<void>) | void>
  }

  let registeredId: string | undefined
  let handler: ((input: unknown, context: unknown) => Promise<unknown>) | undefined
  let disposed = false
  const ctx = {
    location: { directory: "/unused" },
    session: {
      context: async () => history,
      get: async () => null,
      list: async () => ({
        data: [
          {
            id: "s1",
            model: { id: "claude-opus-4", providerID: "anthropic" },
            cost: 0.5,
            tokens: { input: 1000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 1_000, updated: 2_000 },
          },
          {
            id: "s2",
            model: { id: "claude-haiku-4-5", providerID: "anthropic" },
            cost: 0.1,
            tokens: { input: 2000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 3_000, updated: 4_000 },
          },
        ],
        cursor: {},
      }),
    },
    rpc: {
      register: async (definition: { id: string }, handlers: Record<string, typeof handler>) => {
        registeredId = definition.id
        handler = handlers.allTimeTotal
        return {
          dispose: async () => {
            disposed = true
          },
        }
      },
    },
    tool: { transform: async () => ({ dispose: async () => {} }) },
  }
  const cleanup = await plugin.setup(ctx)

  assert.equal(registeredId, ALL_TIME_RPC_ID)
  assert.equal(FootprintRpc.id, ALL_TIME_RPC_ID)
  assert.ok(handler, "allTimeTotal handler must be registered")

  const saved = process.env.OPENCODE_CO2_GRID_INTENSITY
  process.env.OPENCODE_CO2_GRID_INTENSITY = "400"
  try {
    const total = (await handler({}, { signal: new AbortController().signal })) as {
      grams: number
      kwh: number
      sessions: number
    }
    const expected = buildAllTimeTotals(allTimeAggregates.slice(0, 2), 400)
    assert.equal(total.sessions, 2)
    assert.ok(Math.abs(total.kwh - expected.energyKwh) < 1e-12)
    assert.ok(Math.abs(total.grams - expected.co2Grams) < 1e-9)
  } finally {
    if (saved === undefined) delete process.env.OPENCODE_CO2_GRID_INTENSITY
    else process.env.OPENCODE_CO2_GRID_INTENSITY = saved
  }

  if (typeof cleanup === "function") await cleanup()
  assert.equal(disposed, true)
})

test("V2 tui entrypoint: plugins/footprint/tui.tsx default is { id, setup }", async () => {
  const tuiPath = path.join(import.meta.dirname, "plugins", "footprint", "tui.tsx")
  if (isBun) {
    const mod = await import(pathToFileURL(tuiPath).href)
    assert.deepEqual(Object.keys(mod), ["default"])
    const plugin = mod.default as unknown as Record<string, unknown>
    assert.equal(typeof plugin.id, "string")
    assert.equal(typeof plugin.setup, "function", "V2 tui entrypoint needs setup()")
    assert.equal(plugin.server, undefined)
  } else {
    // Node cannot execute TSX: check the entrypoint's shape statically.
    const source = await readFile(tuiPath, "utf8")
    assert.ok(source.includes('export default Plugin.define'))
    assert.ok(source.includes('id: "opencode-footprint.co2-sidebar"'))
    assert.ok(source.includes("setup(context)"))
    assert.ok(source.includes('append: "sidebar.footer"'))
    assert.ok(!source.includes("server("), "V2 tui entrypoint must not export a server")
  }
})

test("V2 server entrypoint reuses the shared lib (plugins/lib) like the V1 plugin", async () => {
  // Both generations import from `../lib/` (respectively `./lib/`), so they
  // share one implementation and the report/sidebar always agree.
  const serverSource = await readFile(path.join(import.meta.dirname, "plugins", "footprint", "index.ts"), "utf8")
  assert.ok(serverSource.includes('from "../lib/co2-core.ts"'))
  assert.ok(serverSource.includes('from "../lib/co2-report.ts"'))
  const tuiPath = path.join(import.meta.dirname, "plugins", "footprint", "tui.tsx")
  const tuiSource = await readFile(tuiPath, "utf8")
  assert.ok(tuiSource.includes('from "../lib/co2-core.ts"'))
  assert.ok(tuiSource.includes('from "../lib/co2-sidebar-logic.ts"'))
  assert.ok(tuiSource.includes('from "../lib/co2-rpc.ts"'))
  assert.ok(tuiSource.includes("context.client.rpc(FootprintRpc)"))
})

// ---------------------------------------------------------------------------
// co2_report tool: built from the host's message history via the SDK client
// ---------------------------------------------------------------------------

type MessagesResponse = { data?: { info: UsageMessage }[]; error?: unknown }

async function loadTool(messages: () => MessagesResponse) {
  const requested: string[] = []
  const client = {
    app: { log: async () => ({}) },
    session: {
      messages: async (options: { path: { id: string } }) => {
        requested.push(options.path.id)
        return messages()
      },
    },
  }
  const hooks = await co2TrackerPlugin.server({ client } as unknown as PluginInput)
  const tool = hooks.tool?.co2_report
  assert.ok(tool)
  return { tool, requested }
}

function toolContext(sessionID: string, directory: string): ToolContext {
  return { sessionID, directory } as unknown as ToolContext
}

async function run(tool: Awaited<ReturnType<typeof loadTool>>["tool"], args: { export?: "json" | "markdown" }, ctx: ToolContext) {
  const output = await tool.execute(args, ctx)
  return typeof output === "string" ? output : output.output
}

test("co2_report tool: reports a resumed session's full history without any live events", async () => {
  const { tool, requested } = await loadTool(() => ({ data: history.map((info) => ({ info })) }))
  const output = await run(tool, {}, toolContext("s-resumed", "/unused"))
  assert.deepEqual(requested, ["s-resumed"])
  assert.ok(output.includes("| Messages | 3 |"))
  assert.ok(output.includes("| Total tokens | 15,450 |"))
  assert.ok(output.includes("| API cost | $0.034000 |"))
  assert.ok(output.includes("| claude-haiku-4-5 | 2,450 |"))
  assert.ok(output.includes("| gpt-5 | 3,000 |"))
})

test("co2_report tool: re-reads history on every call (streamed updates are never double-counted)", async () => {
  const snapshots: UsageMessage[][] = [
    [{ role: "assistant", modelID: "claude-sonnet-4-5", tokens: { input: 100 }, cost: 0.001 }],
    [{ role: "assistant", modelID: "claude-sonnet-4-5", tokens: { input: 100, output: 50 }, cost: 0.002 }],
    [{ role: "assistant", modelID: "claude-sonnet-4-5", tokens: { input: 100, output: 400 }, cost: 0.005 }],
  ]
  let call = 0
  const { tool } = await loadTool(() => ({ data: snapshots[call++].map((info) => ({ info })) }))
  const ctx = toolContext("s1", "/unused")
  await run(tool, {}, ctx)
  await run(tool, {}, ctx)
  const output = await run(tool, {}, ctx)
  assert.ok(output.includes("| Messages | 1 |"))
  assert.ok(output.includes("| Total tokens | 500 |"))
  assert.ok(output.includes("| API cost | $0.005000 |"))
})

test("co2_report tool: no assistant messages yet", async () => {
  const { tool } = await loadTool(() => ({ data: [{ info: { role: "user" } }] }))
  const output = await run(tool, {}, toolContext("s1", "/unused"))
  assert.ok(output.startsWith("No usage data recorded yet"))
})

test("co2_report tool: surfaces a failed history request instead of an empty report", async () => {
  const { tool } = await loadTool(() => ({ error: { name: "NotFoundError" } }))
  const output = await run(tool, {}, toolContext("missing", "/unused"))
  assert.ok(output.startsWith("Could not read this session's messages"))
  assert.ok(output.includes("NotFoundError"))
})

test("co2_report tool: export writes co2-report.json and co2-report.md, both readable", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "co2-export-"))
  try {
    const { tool } = await loadTool(() => ({
      data: [
        {
          info: {
            role: "assistant",
            modelID: "claude-sonnet-4-5",
            providerID: "anthropic",
            tokens: { input: 1000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
            cost: 0.01,
          },
        },
      ],
    }))
    const ctx = toolContext("s1", dir)

    const jsonOutput = await run(tool, { export: "json" }, ctx)
    const jsonPath = path.join(dir, "co2-report.json")
    assert.ok(jsonOutput.includes(jsonPath))
    const parsed = JSON.parse(await readFile(jsonPath, "utf8"))
    assert.equal(parsed.messages, 1)
    assert.equal(parsed.totalTokens, 1500)
    assert.equal(parsed.costUsd, 0.01)
    assert.ok(parsed.co2Grams > 0)
    assert.equal(parsed.providerBreakdown.length, 1)
    assert.equal(parsed.providerBreakdown[0].providerID, "anthropic")
    assert.equal(parsed.providerBreakdown[0].tokens, 1500)
    assert.ok(parsed.providerBreakdown[0].energyKwh > 0)

    const mdOutput = await run(tool, { export: "markdown" }, ctx)
    const mdPath = path.join(dir, "co2-report.md")
    assert.ok(mdOutput.includes(mdPath))
    const mdContent = await readFile(mdPath, "utf8")
    assert.ok(mdContent.includes("Eco Report"))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
