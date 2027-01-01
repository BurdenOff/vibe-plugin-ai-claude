# @vibecontrols/vibe-plugin-ai-claude

<!-- VIBECONTROLS_OSS_BODY_START -->

> Anthropic Claude Code agent — the default reference provider.

## Install

```bash
vibe plugin install @vibecontrols/vibe-plugin-ai-claude
```

Or install the npm package directly into an existing project that hosts the VibeControls agent:

```bash
bun add @vibecontrols/vibe-plugin-ai-claude
# or
npm install @vibecontrols/vibe-plugin-ai-claude
```

## How it works

AI **providers** implement the `AIProvider` contract from `@vibecontrols/vibe-plugin-ai` (meta). Once installed and registered, the agent can route prompts, hooks and MCP requests through this provider alongside any others you have configured. The meta plugin handles fan-out, provider selection and capability negotiation.

This package is a **provider** registered against the `@vibecontrols/vibe-plugin-ai` meta plugin. Install the meta plugin first; this provider plugs into it.

### MCP servers and attached files (CLI mode)

When a session in the VibeControls web app has a saved MCP server selection,
this provider runs Claude Code with exactly those servers: it writes them to
a private temporary file (mode 0600, removed after the run) and passes
`--mcp-config <file> --strict-mcp-config`. An empty selection allows no MCP
server. A session without a selection keeps Claude Code's own MCP
configuration. The provider declares `mcpSupport` in CLI mode only; the SDK
mode calls the API directly and has no MCP client.

Files attached to a message are passed by vibe-plugin-ai as `file`
contexts. Their folders are added with `--add-dir` for that prompt only, so
Claude Code can open images and large files that are not included inline.

### Models

With an API key (or auth token), the model picker shows the models that key
can use, read from the Anthropic Models API (`GET /v1/models`) and reused for
ten minutes. Without a key (Claude CLI sign-in), or when that request fails,
it shows a short built-in list: Claude Sonnet 5.6 (the default), Claude Opus
5.6, Claude Haiku 5.5 and Claude Fable 5.2. The names, limits and prices come
from Anthropic's [models overview](https://platform.claude.com/docs/en/models/overview).
Sessions that already use an older model keep it.

### Errors

API failures are shown in plain words with a code and a next step instead of
the raw JSON body. For example, an account with no credit left reads "Claude
could not answer: the Anthropic account for this API key has no credit
left." with the code `CREDIT_EXHAUSTED` and a pointer to Plans & Billing in
the Claude Console. Other codes: `INVALID_CREDENTIAL`, `PERMISSION_DENIED`,
`MODEL_NOT_FOUND`, `RATE_LIMITED`, `PROVIDER_OVERLOADED`, `PROVIDER_ERROR`.

### Prompt privacy

In CLI mode the prompt, including the conversation context, goes to `claude --print` on standard input. A session's system prompt is written to a new file that only the agent's user can read (mode 0600, in a temporary folder with mode 0700) and passed with `--system-prompt-file`; MCP server settings are passed the same way with `--mcp-config`. These files are deleted when the run ends. On Windows the file modes do not apply; the files are in the temporary folder of the account the agent runs as. Neither the prompt nor the system prompt is part of the command line, so other users of the machine cannot read them in the process list.

## Upstream

- **Claude Code** — <https://github.com/anthropics/claude-code>

## More

- npm: <https://www.npmjs.com/package/@vibecontrols/vibe-plugin-ai-claude>
- Source: <https://github.com/BurdenOff/vibe-plugin-ai-claude>
- Plugin contract / SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- Plugin catalogue: <https://vibecontrols.com/plugins/ai-claude>

<!-- VIBECONTROLS_OSS_BODY_END -->

<!-- VIBECONTROLS_OSS_FOOTER_START -->

---

## About VibeControls

**VibeControls** is the agentic engineering mission control for AI-native teams. Vibe-plugins extend the VibeControls agent with new providers, tools, sessions, tunnels, storage backends, and security stages.

- Website: <https://vibecontrols.com>
- Documentation: <https://docs.vibecontrols.com>
- Plugin SDK: <https://github.com/BurdenOff/vibecontrols-plugin-sdk>
- All plugins: <https://github.com/BurdenOff?q=vibe-plugin-&type=all>

## Credits

This plugin builds on the following upstream open-source projects. All trademarks and copyrights remain with their respective owners.

- **Claude Code** — <https://github.com/anthropics/claude-code>

## License

Released under the [MIT License](./LICENSE).

Copyright (c) 2026 Burdenoff Consultancy Services Private Limited, Algoshred Technologies Private Limited, and all its sister companies.

Maintainer: **Vignesh T.V** — <https://github.com/tvvignesh>

**Note**: this plugin is open source under MIT. The `@vibecontrols/agent` runtime that loads and orchestrates plugins is **closed source** and proprietary to Burdenoff Consultancy Services Pvt. Ltd. If you want a fully self-hostable agent, please open an issue or contact the maintainer.

<!-- VIBECONTROLS_OSS_FOOTER_END -->
