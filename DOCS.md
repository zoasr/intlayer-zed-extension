# Intlayer for Zed — documentation

A Zed extension that runs the [`@intlayer/lsp`](https://www.npmjs.com/package/@intlayer/lsp) language server, plus a thin Node proxy that adds inlay hints and fixes Windows path handling.

---

## 1. What you get

| Feature | Source | Notes |
| --- | --- | --- |
| Go to definition (`F12`) | upstream LSP | `useIntlayer("home")` → `home.content.ts` |
| Find all references (`Shift+F12`) | upstream LSP | both directions (usage ↔ declaration) |
| Hover | upstream LSP | dictionary/field preview with translated values |
| Completion (`"`, `'`, `` ` ``, `.`) | upstream LSP | dictionary keys and content fields |
| Diagnostics | upstream LSP | warns on undeclared dictionary keys |
| Inlay hints | **this extension's proxy** | default-locale value beside `content.foo.bar`; translation value beside `t({...})` |
| Windows `file:///D:/…` support | **this extension's proxy** | upstream produces `/D:/…`, which Node cannot read |

Not provided by the upstream server: rename, code actions, semantic tokens, formatting, workspace symbols, inlay hints.

---

## 2. Design decisions

### 2.1 Rust `cdylib` extension, not a bundled server

Zed extensions are WebAssembly modules. The extension follows the same shape as [`zed-extensions/tsgo`](https://github.com/zed-extensions/tsgo) and [`zed-extensions/vue`](https://github.com/zed-extensions/vue):

- `extension.toml` declares one language server, `intlayer-lsp`, for TypeScript, TSX, JavaScript, JSX, Vue.js, Astro and Svelte.
- `Cargo.toml` builds a `cdylib` against `zed_extension_api`.
- `src/lib.rs` implements `language_server_command` only — no unnecessary hooks.

The server binary is **not** shipped inside the extension. Zed's publishing rules explicitly require language-server extensions to download or locate the server at runtime. `@intlayer/lsp` is installed through `zed::npm_install_package`, which puts it in Zed's extension `work/` directory and lets Zed show installation progress in the UI.

The extension keeps a `did_find_server` flag so subsequent launches skip the registry lookup, and checks `npm_package_installed_version` so new releases are picked up automatically.

### 2.2 Launch with Node + `--stdio` instead of `npx`

The documented Zed setup uses:

```json
{ "lsp": { "intlayer-lsp": { "binary": { "path": "npx", "arguments": ["--yes", "@intlayer/lsp"] } } } }
```

That configuration is fragile:

- On Windows, `npx` is a shell shim (`npx.cmd`); Zed's direct process launch may not resolve it.
- Each launch re-resolves the package rather than using Zed's managed install.
- No explicit transport flag; older published versions of the server require `--stdio` to avoid a startup error.

The extension instead calls `zed::node_binary_path()` and runs `dist/esm/index.mjs` with an explicit `--stdio` argument. The path is resolved from `std::env::current_dir()`, which Zed sets to the extension's work directory — the same location `npm_install_package` uses. This is deterministic across macOS, Linux and Windows.

`language_ids` is intentionally omitted: the Intlayer server never reads the LSP `languageId`, so mapping Zed language names to `typescript`/`typescriptreact`/etc. would add no value.

### 2.3 Why a proxy is needed

`@intlayer/lsp` does not advertise `inlayHintProvider`. Its `initialize` result contains only:

```
textDocumentSync, definitionProvider, referencesProvider,
hoverProvider, completionProvider
```

Zed cannot render inlay hints that a server never sends, so an editor setting alone cannot enable them. `proxy.mjs` sits between Zed and the real server:

1. It forwards every message in both directions, preserving all upstream functionality.
2. Requests are rewritten into distinct ID ranges in each direction, so client- and server-initiated IDs can never collide.
3. It patches the `initialize` response to add `inlayHintProvider: true` and answers `textDocument/inlayHint` itself.
4. It holds a copy of open documents (applying incremental `didChange` edits) so hints can be computed without asking the upstream server.
5. It caches built dictionaries and clears that cache on `workspace/didChangeWatchedFiles`.

### 2.4 Auto-patching the Windows URI bug

The upstream server converts document URIs with:

```js
decodeURIComponent(new URL(uri).pathname)
```

On Windows, `file:///D:/code/project/file.tsx` becomes `/D:/code/project/file.tsx`, which Node treats as `\D:\…` on the current drive. Config resolution then fails and every feature that depends on dictionaries returns nothing.

The proxy rewrites that expression to a `uriToPath(uri)` helper that strips the leading `/` before a drive letter, and applies the patch to the installed package on every launch. Doing it in the proxy (rather than editing the installed package by hand) means the fix survives npm reinstalls and version upgrades.

### 2.5 Regex-based hints, deliberately

Hint extraction uses regular expressions instead of a full JavaScript/TypeScript AST:

- content files: `t({ ... })` calls → default-locale translation;
- source files: `const content = useIntlayer("home")` → `content.foo.bar` usages → dictionary lookup.

This keeps the proxy dependency-free and fast. The known ceiling is documented in `proxy.mjs` with `ponytail:` comments: nested objects inside `t({...})` may truncate a hint, and destructured or aliased usages are not resolved. If those cases matter, replace the regexes with `oxc-parser` (already an upstream dependency) and walk the AST.

### 2.6 Server ordering matters in Zed

Zed sends definition and reference requests to the **first** language server that advertises the capability. Completion and diagnostics are aggregated from all servers.

With this configuration:

```json
"language_servers": ["intlayer-lsp", "typescript-ls", "!vtsls", "!typescript-language-server", "..."]
```

Intlayer handles dictionary navigation while `typescript-ls` still handles ordinary TypeScript symbols. If `typescript-ls` is listed first, `F12` and `Shift+F12` never reach the Intlayer server and appear to "do nothing" even though completion and diagnostics work.

### 2.7 No automatic dictionary build

The upstream server sends a custom `intlayer/dictionariesNotBuilt` notification when a project has no built dictionaries. The VS Code extension responds by running a build. Zed's extension API has no equivalent hook, so this extension does not attempt it — you run `npx intlayer build` yourself. The server then reads `.intlayer/unmerged_dictionary/*.json` and resolves everything normally.

---

## 3. Installation

### Prerequisites

- Zed with extension support.
- **Rust installed via [rustup](https://rustup.rs).** Zed refuses to build dev extensions with a standalone Rust install; it needs `rustup` to add the `wasm32-wasip2` target. Verify with `rustup target list --installed` — it should include `wasm32-wasip2`.
- Node.js (Zed provides its own Node binary; no global install of `@intlayer/lsp` is needed).

> **Windows PATH note:** system `PATH` entries take precedence over user `PATH`. If an older standalone Rust (for example `C:\Program Files\Rust stable MSVC …\bin`) is on the system PATH, Zed will use that `cargo` and fail with `can't find crate for core`. Remove that entry from the *system* PATH (admin) or put `%USERPROFILE%\.cargo\bin` ahead of it there.

### Install as a dev extension

1. Open Zed's command palette (`ctrl-shift-p` on Windows/Linux, `cmd-shift-p` on macOS).
2. Run `zed: extensions`.
3. Click **Install Dev Extension** (or run `zed: install dev extension`) and select this folder.
4. Zed compiles the Rust crate to WebAssembly and installs it. The Extensions page shows it as a dev extension.

After changing any Rust or `proxy.mjs` source, run `zed: rebuild dev extension`. Restart Zed after changing `settings.json` or the PATH.

### Recommended settings

```json
{
  "inlay_hints": {
    "enabled": true,
    "show_type_hints": true,
    "show_parameter_hints": true
  },
  "languages": {
    "TypeScript": {
      "language_servers": ["intlayer-lsp", "typescript-ls", "!vtsls", "!typescript-language-server", "..."]
    },
    "TSX": {
      "language_servers": ["intlayer-lsp", "typescript-ls", "!vtsls", "!typescript-language-server", "..."]
    },
    "JavaScript": {
      "language_servers": ["intlayer-lsp", "typescript-ls", "!vtsls", "!typescript-language-server", "..."]
    },
    "JSX": {
      "language_servers": ["intlayer-lsp", "typescript-ls", "!vtsls", "!typescript-language-server", "..."]
    }
  }
}
```

Do **not** add an `lsp.intlayer-lsp.binary` override — it replaces the extension's `language_server_command` and reverts to the fragile `npx`/`bunx` launch.

---

## 4. Usage

1. In your project, create `intlayer.config.ts` (or `.js`) and content files such as `src/contents/home.content.ts`.
2. Build dictionaries: `npx intlayer build`. Keep the dev server running during development if your setup regenerates them on change.
3. Open a component that uses a dictionary:

   ```tsx
   const content = useIntlayer("home");
   // …
   <h3>{content.showcase.projects.link.title}</h3>
   ```

4. Try:
   - `F12` on `"home"` → jumps to `key: "home"` in `home.content.ts`.
   - `Shift+F12` on `key: "home"` in the content file → all call sites.
   - Hover on a field usage → translated values.
   - Type `useIntlayer("` → dictionary key completion.
   - Use an undeclared key → warning diagnostic.
   - Inlay hints appear after `content.showcase.projects.link.title` and after `t({...})` in content files.

The server is monorepo-aware: it resolves the closest `intlayer.config.*` to each file, so multiple packages in one workspace use their own dictionaries.

### Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| Dev install fails with `can't find crate for core` | Zed is using a non-rustup toolchain without `wasm32-wasip2` | Install rustup; fix PATH precedence; restart Zed |
| No `F12` / `Shift+F12` | Another server is first in `language_servers` | Put `intlayer-lsp` first |
| No definitions at all | Dictionaries not built | `npx intlayer build`, then `editor: restart language server` |
| Hints missing | Zed hint settings off | Enable `inlay_hints` and `show_type_hints` |
| Only regex-level hints | Aliased/destructured variables | Known ceiling; needs AST-based extraction |
| Stale hints after rebuild | Dictionary cache | Proxy clears on watched-file changes; restart server if needed |

Logs are in `Zed.log` (`zed: open log`). For verbose output, quit Zed and relaunch with `zed --foreground`.

---

## 5. Comparison with other editors

| Editor | Setup | LSP features | Inlay hints | Dictionary build trigger | Notes |
| --- | --- | --- | --- | --- | --- |
| **VS Code** | Install the Intlayer VS Code extension; LSP bundled since v8.12.0 and starts automatically | Definition, references, hover, completion, diagnostics | Not provided by the LSP | Yes — the extension handles `dictionariesNotBuilt` by building | Richest integration: also adds visual editor, CMS commands, translation/build commands from the palette, and a content→component definition provider |
| **Cursor / Windsurf** | Same VS Code extension | Same as VS Code | No | Yes | VS Code forks; identical extension ecosystem |
| **Claude Code** | `npm install -g @intlayer/lsp`, then install the Intlayer plugin from the marketplace | Definition, references, hover | No | No | Starts on `.ts`, `.tsx`, `.js`, `.jsx`, `.vue`, `.astro`, `.svelte`; may require `ENABLE_LSP_TOOL=1`. No editor UI, so hints are not applicable |
| **Neovim** (`lspconfig`) | Manual `configs.intlayer_lsp` with `cmd = { 'npx', '--yes', '@intlayer/lsp' }`, filetypes and `root_dir` patterns | Definition, references (and whatever the LSP advertises) | No | No | Relies on `npx` availability; no managed install/update |
| **coc.nvim** | `coc-settings.json` `languageserver` entry with `npx @intlayer/lsp`, filetypes and root patterns | Same as raw LSP | No | No | Same trade-offs as Neovim |
| **Helix** | `[language-server.intlayer-lsp]` with `command = "npx"`, then per-language `language-servers` | Same as raw LSP | No | No | Simple config, but no package management |
| **Zed (documented manual config)** | `lsp.intlayer-lsp.binary` with `npx --yes @intlayer/lsp` + per-language server lists | Same as raw LSP | No | No | Fragile on Windows, unversioned launch, no explicit `--stdio`; definition/references can be shadowed by a higher-priority TypeScript server |
| **Zed (this extension)** | Dev extension install; npm install/update handled by Zed; node binary + `--stdio` | Full upstream feature set | **Yes** — proxy-generated value hints | No — run `npx intlayer build` | Adds Windows URI fix and inlay hints; still relies on a manual build, and hints use regex extraction |

### Why Zed still needs the proxy

VS Code's advantage is mostly *editor-side* features it adds around the LSP (build commands, visual editor, content→component navigation). A Zed extension cannot contribute arbitrary editor UI through the language-server API, but it can intercept the protocol. That is why this project adds value at the protocol layer instead: inlay hints and Windows path normalization, without touching upstream Intlayer code.

---

## 6. Repository layout

```
intlayer-zed-extension/
├── extension.toml      # manifest + language server registration
├── Cargo.toml          # cdylib crate, zed_extension_api
├── src/lib.rs          # install/update, write proxy, build Command
├── proxy.mjs           # bidirectional LSP proxy + hint generation + URI patch
├── README.md           # quick start
└── DOCS.md             # this document
```
