# Intlayer for Zed

Zed extension that runs the [`@intlayer/lsp`](https://www.npmjs.com/package/@intlayer/lsp) language server.

See [DOCS.md](./DOCS.md) for design decisions, full installation/usage instructions, and a comparison with VS Code, Claude Code, Neovim, coc.nvim and Helix.

## Install

Zed → `cmd-shift-p` → `zed: extensions` → `Install Dev Extension…` → select this folder.

## Use

The server attaches to TypeScript, TSX, JavaScript, JSX, Vue.js, Astro and Svelte files automatically. It is installed and updated through Zed's npm package manager on first launch.

A small Node proxy wraps the language server to add inlay hints and to fix Windows `file:///D:/...` URI handling. Hints show the default-locale value beside `content.foo.bar` usages in components (and beside `t({...})` in content files). Enable hints in Zed with:

```json
{ "inlay_hints": { "enabled": true, "show_type_hints": true, "show_parameter_hints": true } }
```

Build your dictionaries first, otherwise there is nothing to resolve:

```bash
npx intlayer build
```

To keep other language servers alongside it, add to `~/.config/zed/settings.json`:

```json
{
  "languages": {
    "TypeScript": { "language_servers": ["intlayer-lsp", "..."] }
  }
}
```
