---
description: Install the opencode-footprint CO2 tracker plugin
---
Install the opencode-footprint plugin into this project from its latest tagged release. Never download files from the `main` branch. Follow these steps exactly, from the project root:

1. Resolve the latest release tag and download that release's source archive into a temporary directory. The snippet only prints errors (it never exits the shell). If it prints a line starting with `ERROR`, stop and report that line to the user:
   ```sh
   TAG=$(curl -fsSL https://api.github.com/repos/scaccogatto/opencode-footprint/releases/latest | sed -n 's/^ *"tag_name": *"\([^"]*\)".*/\1/p')
   SRC=""
   case "$TAG" in
     v[0-9]*)
       SRC=$(mktemp -d) &&
       curl -fsSL "https://github.com/scaccogatto/opencode-footprint/archive/refs/tags/$TAG.tar.gz" | tar -xz -C "$SRC" --strip-components=1 &&
       test -f "$SRC/.opencode/plugins/co2-tracker.ts" &&
       echo "Installing opencode-footprint $TAG from $SRC" ||
       echo "ERROR: could not download or unpack release $TAG" >&2
       ;;
     *) echo "ERROR: could not resolve the latest release tag" >&2 ;;
   esac
   ```
2. Copy the plugin files from the release into this project, overwriting older copies of the same files. This copies both the V1 plugin files (`co2-tracker.ts`, `co2-sidebar.tsx`) and the V2 entrypoints under `plugins/footprint/`, all sharing `plugins/lib/`:
   ```sh
   mkdir -p .opencode/plugins .opencode/commands
   cp -R "$SRC/.opencode/plugins/." .opencode/plugins/
   cp "$SRC/.opencode/commands/co2.md" .opencode/commands/co2.md
   ```
3. Register the V1 sidebar panel for OpenCode 1.x: if `.opencode/tui.json` does not exist, copy `$SRC/.opencode/tui.json` to it. If it exists, add `"./plugins/co2-sidebar.tsx"` to its `plugin` array (keep every existing entry). On 1.x, TUI plugins are not auto-discovered from `.opencode/plugins/`, unlike the server plugin. On OpenCode 2.x `tui.json` is not needed: the V2 TUI entrypoint (`plugins/footprint/tui.tsx`) and server entrypoint (`plugins/footprint/index.ts`) are auto-discovered from their path.
4. Merge the `dependencies` object of `$SRC/.opencode/package.json` into `.opencode/package.json` (create the file with just that `dependencies` object if it doesn't exist). Use the release's exact versions for those packages. Do not copy its `devDependencies` or `scripts`.
5. Run `bun install` inside `.opencode/`.
6. Delete the temporary directory (`rm -rf "$SRC"`), then confirm the installation by listing the installed files and reporting the installed release tag. Remind the user that the plugin needs OpenCode 1.18.0 or later.
