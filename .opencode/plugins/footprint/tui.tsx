// TUI part of opencode-footprint for the OpenCode V2 plugin API.
//
// Renders a sidebar footer panel: session eco grade + CO2/kWh on one line,
// the all-time (cross-session) total on a second line. All the math lives in
// the shared lib/ modules (plain, unit-testable .ts files). This file only
// wires reactive message reads and the RPC result to those pure functions
// and renders the resulting strings.
//
// The session line is computed locally from the session's message history.
// The total line comes from the server plugin's `allTimeTotal` RPC (same
// session-list aggregation as `co2_report(scope: "all")`, so the sidebar
// matches `/co2 all` across every session on this host). If the RPC is
// unavailable, the panel falls back to the durable local lifetime store.
//
// V1 registered a `sidebar_footer` "single winner" slot; the V2 entrypoint
// uses the regular `sidebar.footer` slot (additive, so the built-in footer
// stays), and the same `co2.lifetime.sessions` storage key as V1.
import { Plugin } from "@opencode/plugin/tui"
import type { ResolvedTheme } from "@opencode/theme/tui"
import { createEffect, createMemo, createSignal, Show } from "solid-js"
import {
  getGridIntensity,
  summarizeLifetime,
  type LifetimeSessionTotal,
  type LifetimeSessions,
  type LifetimeSummary,
  type UsageMessage,
} from "../lib/co2-core.ts"
import {
  computeSessionCo2,
  formatLifetimeLine,
  formatSessionLine,
  formatTotalLine,
  normalizeTotalSummary,
} from "../lib/co2-sidebar-logic.ts"
import { FootprintRpc } from "../lib/co2-rpc.ts"

const KV_KEY = "co2.lifetime.sessions"
const REFRESH_DELAY_MS = 300

export default Plugin.define({
  id: "opencode-footprint.co2-sidebar",
  setup(context) {
    // Durable, cross-restart store holding one running total per session id
    // (same key the V1 plugin used, same upsert semantics). Also the fallback
    // when the server RPC is unavailable.
    const [lifetime, setLifetime] = context.storage.store<LifetimeSessions>(KV_KEY, { initial: {} })
    const [allTime, setAllTime] = createSignal<LifetimeSummary | undefined>(undefined)
    const rpc = context.client.rpc(FootprintRpc)
    const rpcOptions = context.location ? { location: context.location } : undefined
    let disposed = false
    let refreshTimer: ReturnType<typeof setTimeout> | undefined

    const fetchAllTime = async () => {
      try {
        const total = normalizeTotalSummary(await rpc.allTimeTotal({}, rpcOptions))
        if (!disposed && total) setAllTime(total)
      } catch {
        // Older server plugin without the RPC: keep the local store fallback.
      }
    }

    const refreshAllTime = () => {
      if (disposed) return
      if (refreshTimer !== undefined) clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void fetchAllTime()
      }, REFRESH_DELAY_MS)
    }

    context.ui.slot({
      append: "sidebar.footer",
      render: ({ sessionID }) => (
        <Footer
          sessionID={sessionID}
          lifetime={lifetime}
          setLifetime={setLifetime}
          allTime={allTime}
          theme={context.theme}
          messageList={(sid) => context.data.session.message.list(sid) ?? []}
        />
      ),
    })

    // Force the TUI to resync message data whenever a step finishes or usage
    // figures change, so the panel never lags behind the session. The same
    // events refresh the all-time total (debounced: one RPC call per burst).
    const refresh = (event: { data?: { sessionID?: string } }) => {
      const sessionID = event.data?.sessionID
      if (!sessionID) return
      void context.data.session.message.sync(sessionID)
      context.data.session.message.invalidate(sessionID)
      refreshAllTime()
    }
    const stopStep = context.data.on("session.step.ended", refresh)
    const stopUsage = context.data.on("session.usage.updated", refresh)

    void fetchAllTime()

    return () => {
      disposed = true
      if (refreshTimer !== undefined) clearTimeout(refreshTimer)
      stopStep()
      stopUsage()
    }
  },
})

function Footer(props: {
  sessionID?: string
  lifetime: LifetimeSessions
  setLifetime: (update: (draft: Record<string, LifetimeSessionTotal>) => void) => unknown
  allTime: () => LifetimeSummary | undefined
  theme: ResolvedTheme
  messageList: (sessionID: string) => readonly (UsageMessage | null | undefined)[]
}) {
  const sessionID = () => props.sessionID ?? ""
  const messages = createMemo(() => (sessionID() ? props.messageList(sessionID()) : []))
  const summary = createMemo(() => computeSessionCo2(messages(), getGridIntensity()))

  // Persist this session's latest running total into the durable store as a
  // side effect. Overwriting (upserting) this session's entry rather than
  // accumulating a delta keeps re-renders, reconnects, and TUI restarts from
  // ever double-counting it. Empty sessions are skipped, so merely opening a
  // session never inflates the lifetime counters.
  createEffect(() => {
    if (summary().messages === 0) return
    const sid = sessionID()
    if (!sid) return
    const total = { grams: summary().co2Grams, kwh: summary().energyKwh }
    void props.setLifetime((draft) => {
      draft[sid] = total
    })
  })

  const localLifetime = createMemo(() => summarizeLifetime(props.lifetime ?? {}))
  const totalLine = createMemo(() => {
    const total = props.allTime()
    return total ? formatTotalLine(total) : formatLifetimeLine(localLifetime())
  })

  return (
    <Show when={summary().messages > 0}>
      <box flexDirection="column">
        <text fg={props.theme.text.base}>{formatSessionLine(summary())}</text>
        <text fg={props.theme.text.muted ?? props.theme.text.base}>{totalLine()}</text>
      </box>
    </Show>
  )
}
