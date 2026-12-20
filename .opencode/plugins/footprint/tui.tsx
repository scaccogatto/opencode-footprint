// TUI part of opencode-footprint for the OpenCode V2 plugin API.
//
// Renders a sidebar footer panel: session eco grade + CO2/kWh on one line,
// an all-time (cross-session) total on a second line. All the math lives in
// lib/co2-core.ts and lib/co2-sidebar-logic.ts (plain, unit-testable .ts
// modules). This file only wires reactive message reads to those pure
// functions and renders the resulting strings.
//
// V1 registered a `sidebar_footer` "single winner" slot; the V2 entrypoint
// uses the regular `sidebar.footer` slot (additive, so the built-in footer
// stays), and the same `co2.lifetime.sessions` storage key as V1.
import { Plugin } from "@opencode/plugin/tui"
import type { ResolvedTheme } from "@opencode/theme/tui"
import { createEffect, createMemo, Show } from "solid-js"
import {
  getGridIntensity,
  summarizeLifetime,
  type LifetimeSessionTotal,
  type LifetimeSessions,
  type UsageMessage,
} from "../lib/co2-core.ts"
import { computeSessionCo2, formatLifetimeLine, formatSessionLine } from "../lib/co2-sidebar-logic.ts"

const KV_KEY = "co2.lifetime.sessions"

export default Plugin.define({
  id: "opencode-footprint.co2-sidebar",
  setup(context) {
    // Durable, cross-restart store holding one running total per session id
    // (same key the V1 plugin used, same upsert semantics).
    const [lifetime, setLifetime] = context.storage.store<LifetimeSessions>(KV_KEY, { initial: {} })

    context.ui.slot({
      append: "sidebar.footer",
      render: ({ sessionID }) => (
        <Footer
          sessionID={sessionID}
          lifetime={lifetime}
          setLifetime={setLifetime}
          theme={context.theme}
          messageList={(sid) => context.data.session.message.list(sid) ?? []}
        />
      ),
    })

    // Force the TUI to resync message data whenever a step finishes or usage
    // figures change, so the panel never lags behind the session.
    const refresh = (event: { data?: { sessionID?: string } }) => {
      const sessionID = event.data?.sessionID
      if (!sessionID) return
      void context.data.session.message.sync(sessionID)
      context.data.session.message.invalidate(sessionID)
    }
    const stopStep = context.data.on("session.step.ended", refresh)
    const stopUsage = context.data.on("session.usage.updated", refresh)

    return () => {
      stopStep()
      stopUsage()
    }
  },
})

function Footer(props: {
  sessionID?: string
  lifetime: LifetimeSessions
  setLifetime: (update: (draft: Record<string, LifetimeSessionTotal>) => void) => unknown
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

  const lifetime = createMemo(() => summarizeLifetime(props.lifetime ?? {}))

  return (
    <Show when={summary().messages > 0}>
      <box flexDirection="column">
        <text fg={props.theme.text.base}>{formatSessionLine(summary())}</text>
        <text fg={props.theme.text.muted ?? props.theme.text.base}>{formatLifetimeLine(lifetime())}</text>
      </box>
    </Show>
  )
}
