// RPC contract shared by the V2 server plugin (which registers the handler)
// and the V2 TUI plugin (which calls it from the sidebar). The definition is
// plain JSON Schema data so importing this module never pulls a runtime
// dependency into either side of the plugin.
import type { Rpc } from "@opencode/plugin/rpc"

export const ALL_TIME_RPC_ID = "opencode-footprint"

export const FootprintRpc: Rpc.PortableDefinition = {
  id: ALL_TIME_RPC_ID,
  methods: {
    allTimeTotal: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          grams: { type: "number" },
          kwh: { type: "number" },
          sessions: { type: "number" },
        },
        required: ["grams", "kwh", "sessions"],
        additionalProperties: false,
      },
    },
  },
  events: {},
}
