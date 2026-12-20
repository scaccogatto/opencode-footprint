// Server part of opencode-footprint for the OpenCode V2 plugin API.
//
// Same plugin, second entrypoint: OpenCode's V2 loader discovers
// `plugins/<name>/index.ts` by convention (latest V2.x with V1.x support),
// so the V1 plugin files (`plugins/co2-tracker.ts`, `plugins/co2-sidebar.tsx`)
// continue to work too and both read the same `plugins/lib/` modules.
//
// Registers a single tool, `co2_report`, that rebuilds the eco report from
// the session's full message history on every call (the same source the
// sidebar reads), so it covers resumed sessions and messages sent before the
// current OpenCode process started. With `scope: "all"` it reports the
// all-time footprint summed across every session on this host.
import { Plugin } from "@opencode/plugin"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { getGridIntensity, type UsageMessage } from "../lib/co2-core.ts"
import {
  buildAllTimeTotals,
  buildReportData,
  buildSessionStats,
  formatAllTimeTotals,
  formatReport,
  normalizeAggregateTokens,
  type SessionAggregate,
} from "../lib/co2-report.ts"
import { FootprintRpc } from "../lib/co2-rpc.ts"

const NO_DATA_MESSAGE =
  "No usage data recorded yet for this session. " +
  "Start a conversation and check back -- your eco report will be waiting!"

export default Plugin.define({
  id: "opencode-footprint.co2-tracker",
  async setup(ctx) {
    // Project directory this plugin instance loaded in: the target for
    // `export: "json"` / `export: "markdown"` report files.
    const projectDirectory = ctx.location?.directory

    // Session-level usage aggregate (Session.Info): token totals and cost that
    // survive compaction, unlike the active context message list which only
    // holds messages after the last compaction.
    type SessionInfoShape = {
      model?: { id?: unknown; providerID?: unknown }
      cost?: unknown
      tokens?: unknown
      time?: { created?: unknown; updated?: unknown }
    }
    const sessionInfo = async (sessionID: string): Promise<SessionAggregate | null> => {
      try {
        const get = (ctx.session as { get?: (args: { sessionID: string }) => Promise<unknown> }).get
        if (typeof get !== "function") return null
        const info = (await get({ sessionID })) as SessionInfoShape | null | undefined
        if (!info) return null
        return {
          modelID: typeof info.model?.id === "string" ? info.model.id : undefined,
          providerID: typeof info.model?.providerID === "string" ? info.model.providerID : undefined,
          costUsd: typeof info.cost === "number" ? info.cost : undefined,
          tokens: normalizeAggregateTokens(info.tokens),
          created: typeof info.time?.created === "number" ? info.time.created : undefined,
          updated: typeof info.time?.updated === "number" ? info.time.updated : undefined,
        }
      } catch {
        return null // host without session.get support: fall back to messages only
      }
    }

    // Paginate the full host session list (Session.Info per session: model,
    // tokens, cost, time). Serves the "all sessions" footprint so it covers
    // sessions older than the current process and survives compaction.
    type SessionListSdk = {
      list?: (args: {
        order?: string
        limit?: number
        cursor?: string | null
      }) => Promise<{ data?: unknown[]; cursor?: { next?: string | null } } | unknown[]>
    }
    const allSessionInfos = async (): Promise<SessionAggregate[]> => {
      const sdk = ctx.session as SessionListSdk
      if (typeof sdk.list !== "function") return []
      const out: SessionAggregate[] = []
      const seen = new Set<string>()
      let cursor: string | null | undefined
      for (let page = 0; page < 50; page++) {
        let resp: { data?: unknown[]; cursor?: { next?: string | null } } = {}
        try {
          const r = (await sdk.list({ order: "asc", limit: 100, cursor: cursor ?? undefined })) as
            | { data?: unknown[]; cursor?: { next?: string | null } }
            | unknown[]
          resp = Array.isArray(r) ? { data: r } : r
        } catch {
          break // listing stopped early: aggregate what we already have
        }
        for (const item of resp.data ?? []) {
          const info = item as SessionInfoShape & { id?: string }
          if (!info?.id || seen.has(info.id)) continue
          seen.add(info.id)
          out.push({
            modelID: typeof info.model?.id === "string" ? info.model.id : undefined,
            providerID: typeof info.model?.providerID === "string" ? info.model.providerID : undefined,
            costUsd: typeof info.cost === "number" ? info.cost : undefined,
            tokens: normalizeAggregateTokens(info.tokens),
            created: typeof info.time?.created === "number" ? info.time.created : undefined,
            updated: typeof info.time?.updated === "number" ? info.time.updated : undefined,
          })
        }
        cursor = resp.cursor?.next ?? null
        if (!cursor) break
      }
      return out
    }

    // All-time total for the TUI sidebar, computed with the exact same
    // session-list aggregation as `co2_report(scope: "all")` so both views
    // always agree.
    const allTimeTotal = async () => {
      const aggregates = await allSessionInfos()
      const totals = buildAllTimeTotals(aggregates, getGridIntensity())
      return { grams: totals.co2Grams, kwh: totals.energyKwh, sessions: totals.sessions }
    }

    let disposeRpc: (() => Promise<void>) | undefined
    if (ctx.rpc && typeof ctx.rpc.register === "function") {
      const registration = await ctx.rpc.register(FootprintRpc, {
        allTimeTotal: async () => allTimeTotal(),
      })
      disposeRpc = () => registration.dispose()
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "co2_report",
        description:
          "Shows the estimated CO2 carbon footprint of the current OpenCode session. " +
          "Generates an eco report with session grade (A+ to F), carbon footprint breakdown, " +
          "real-world equivalents, token usage, and actionable tips to code greener. " +
          "With `scope: \"all\"`, returns the all-time footprint summed across every " +
          "OpenCode session on this host, since the first recorded session. " +
          "Call this tool when the user asks about CO2, carbon footprint, " +
          "environmental impact, or energy usage of their session. " +
          'Pass `export: "json"` or `export: "markdown"` to also write the report ' +
          "to a co2-report file in the project directory.",
        input: {
          type: "object",
          properties: {
            export: {
              type: "string",
              enum: ["json", "markdown"],
              description: "Also write the report to co2-report.<ext> in the project directory.",
            },
            scope: {
              type: "string",
              enum: ["session", "all"],
              description: '"session" (default): current session only. "all": every OpenCode session on this host.',
            },
          },
          additionalProperties: false,
        },
        async execute(input, context) {
          const args = (input ?? {}) as { export?: "json" | "markdown"; scope?: "session" | "all" }
          const grid = getGridIntensity()

          // All-time scope: sum every session's aggregate from session.list.
          if (args.scope === "all") {
            const allAggregates = await allSessionInfos()
            const totals = buildAllTimeTotals(allAggregates, grid)
            if (totals.sessions === 0) return { content: NO_DATA_MESSAGE }
            const report = formatAllTimeTotals(totals, grid, Date.now())
            if (!args.export) return { content: report }
            const ext = args.export === "json" ? "json" : "md"
            const content =
              args.export === "json" ? JSON.stringify(totals, null, 2) : report
            if (projectDirectory) {
              const filePath = path.join(projectDirectory, `co2-alltime.${ext}`)
              await writeFile(filePath, content, "utf8")
              return { content: `${report}\n\n*Exported to \`${filePath}\`*` }
            }
            return { content: report }
          }

          const response = await ctx.session.context({ sessionID: context.sessionID })
          const messages = (response ?? []) as readonly UsageMessage[]
          const aggregate = await sessionInfo(context.sessionID)
          const stats = buildSessionStats(messages, aggregate)
          if (stats.messages === 0) return { content: NO_DATA_MESSAGE }

          const data = buildReportData(stats, grid)
          const report = formatReport(data)
          if (!args.export) return { content: report }

          const ext = args.export === "json" ? "json" : "md"
          const content = args.export === "json" ? JSON.stringify(data, null, 2) : report
          if (projectDirectory) {
            const filePath = path.join(projectDirectory, `co2-report.${ext}`)
            await writeFile(filePath, content, "utf8")
            return { content: `${report}\n\n*Exported to \`${filePath}\`*` }
          }
          return { content: report }
        },
      })
    })

    return async () => {
      if (disposeRpc) await disposeRpc()
    }
  },
})
