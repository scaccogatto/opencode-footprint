---
description: View your CO2 footprint (current session + all-time total)
---

Show the user both the current session's carbon footprint and the cumulative
all-time footprint by running the `co2_report` tool twice, then present both
reports:

```js
const session = await tools.co2_report({})
const allTime = await tools.co2_report({ scope: "all" })
```

1. Present the **full session report** first (session grade, Wh, g CO2e,
   per-model breakdown, real-world equivalents, token breakdown).
2. Then present a **"Cumulative" section** with the all-time totals:
   number of sessions, period covered, total tokens, energy, **total CO2e
   (kg)**, and API cost.

If the user's intent is only the all-time report (for example they typed
`/co2 all` or asked for "the total since the beginning"), run only
`tools.co2_report({ scope: "all" })` and present it in full.

Note: grid intensity defaults to 400 gCO2/kWh (IEA global average); override
with the `OPENCODE_CO2_GRID_INTENSITY` env var.
