// Pure logic backing the TUI sidebar panel (co2-sidebar.tsx). Kept in its
// own plain .ts module (no JSX) so it can be unit tested directly. The
// component only renders precomputed strings from here.
//
// Lives under plugins/lib/ for the same reason as co2-core.ts: OpenCode's
// server plugin loader globs only the top level of plugins/.
import {
  aggregateTokensByModel,
  computeModelEnergyBreakdown,
  countAssistantMessages,
  getEcoGrade,
  sumEnergyKwh,
  type LifetimeSummary,
  type UsageMessage,
} from "./co2-core.ts"

export interface SessionCo2Summary {
  grade: string
  co2Grams: number
  energyKwh: number
  messages: number
}

export function computeSessionCo2(
  messages: readonly (UsageMessage | null | undefined)[],
  gridIntensityGco2PerKwh: number,
): SessionCo2Summary {
  const energyKwh = sumEnergyKwh(computeModelEnergyBreakdown(aggregateTokensByModel(messages)))
  const co2Grams = energyKwh * gridIntensityGco2PerKwh
  const assistantMessages = countAssistantMessages(messages)
  const grade = getEcoGrade(co2Grams, assistantMessages)
  return { grade: grade.grade, co2Grams, energyKwh, messages: assistantMessages }
}

export function formatSessionLine(summary: SessionCo2Summary): string {
  return `${summary.grade}  ${summary.co2Grams.toFixed(2)}g CO2  ${summary.energyKwh.toFixed(4)} kWh`
}

export function formatLifetimeLine(lifetime: LifetimeSummary | undefined): string {
  // Defensive: the storage signal can briefly be undefined before hydration.
  if (!lifetime) return "lifetime: n/a"
  return `lifetime: ${lifetime.grams.toFixed(1)} g`
}

export function formatTotalLine(total: LifetimeSummary | undefined): string {
  if (!total) return "total: n/a"
  const amount = total.grams >= 1000 ? `${(total.grams / 1000).toFixed(1)} kg` : `${total.grams.toFixed(1)} g`
  const sessions = total.sessions === 1 ? "1 session" : `${total.sessions} sessions`
  return `total: ${amount} (${sessions})`
}

// Narrow the RPC payload before trusting it: JSON Schema output is typed as
// unknown on the client even though the server validates it at runtime.
export function normalizeTotalSummary(value: unknown): LifetimeSummary | undefined {
  if (!value || typeof value !== "object") return undefined
  const record = value as Record<string, unknown>
  const { grams, kwh, sessions } = record
  if (
    typeof grams !== "number" ||
    !Number.isFinite(grams) ||
    typeof kwh !== "number" ||
    !Number.isFinite(kwh) ||
    typeof sessions !== "number" ||
    !Number.isFinite(sessions)
  ) {
    return undefined
  }
  return { grams, kwh, sessions }
}
