/**
 * vibe-plugin-claude
 *
 * Claude AI agent provider for VibeControls Agent.
 * Implements the AIAgentProvider interface with dual-mode support:
 * - SDK mode: Uses @anthropic-ai/sdk for direct API access
 * - CLI mode: Uses the `claude` CLI with `--print` flag
 *
 * Mode auto-detection: SDK if ANTHROPIC_API_KEY is set, CLI if `claude`
 * binary is found, error if neither is available.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { Elysia } from "elysia";
import {
  cliFailureMessage,
  cliVersion,
  hostEnv,
  installNpmCli,
  KILL_GRACE_MS,
  prereqInstallResult,
  resolveCli,
  type CliErrorHint,
  type InstallOutcome,
  type VendorCliEnv,
} from "./vendor-cli.js";
import type {
  HostServices,
  VibePlugin,
  ProfileContext,
} from "@vibecontrols/plugin-sdk";
import {
  BoundLogger,
  ProviderRegistry,
  TelemetryEmitter,
  createLifecycleHooks,
} from "@vibecontrols/plugin-sdk";

// ── AI Provider Contract Types ──────────────────────────────────────────
// (provider-specific contract — kept inline; not part of the SDK surface)

type ProviderMode = "sdk" | "cli";

interface AIModelInfo {
  id: string;
  name: string;
  provider: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsVision: boolean;
  supportsStreaming: boolean;
  inputPricePerMToken: number;
  outputPricePerMToken: number;
}

interface AIProviderCapabilities {
  streaming: boolean;
  vision: boolean;
  fileAttachments: boolean;
  toolUse: boolean;
  mcpSupport: boolean;
  /** Modes in which a per-session MCP selection is enforced. */
  mcpSupportedModes?: ProviderMode[];
  voiceMode: boolean;
  cancelSupport: boolean;
  modelListing: boolean;
  supportedPermissionModes?: PermissionMode[];
}

interface AIFileAttachment {
  filename: string;
  mimeType: string;
  content: Buffer | string;
  size: number;
}

type AISessionStatus =
  "active" | "idle" | "processing" | "error" | "terminated";
type AILogType =
  "input" | "output" | "thinking" | "event" | "error" | "metadata";

export type PermissionMode = "plan" | "acceptEdits" | "fullAuto";

export const CLI_SUPPORTED_PERMISSION_MODES: readonly PermissionMode[] = [
  "plan",
  "acceptEdits",
  "fullAuto",
];

interface AISessionConfig {
  name: string;
  agentType: string;
  model?: string;
  maxTokens?: number;
  temperature?: number;
  systemPrompt?: string;
  workingDirectory?: string;
  /** Autonomy level for CLI mode; ignored by the SDK adapter. */
  permissionMode?: PermissionMode;
  providerConfig?: Record<string, unknown>;
  /**
   * MCP servers this session may use, chosen in the web app and resolved by
   * vibe-plugin-ai (BOFF-25852). When set, the CLI runs with exactly these
   * servers (`--mcp-config` + `--strict-mcp-config`); an empty map allows
   * none. When absent, Claude Code keeps its own MCP configuration.
   */
  mcpConfig?: McpConfig;
  /**
   * Extra directories the CLI may read for this prompt (attachment folders,
   * BOFF-25851). Set per prompt, not stored on the session.
   */
  additionalDirectories?: string[];
}

export interface McpConfig {
  mcpServers: Record<string, unknown>;
}

interface AISession {
  id: string;
  name: string;
  status: AISessionStatus;
  agentType: string;
  provider: string;
  config: AISessionConfig;
  stats: AIUsageStats;
  createdAt: string;
  updatedAt: string;
}

interface AIContext {
  id: string;
  type: string;
  content: string;
  metadata?: Record<string, unknown>;
}

interface AIResponse {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  thinkingSteps?: string[];
  durationMs: number;
  metadata?: Record<string, unknown>;
}

interface AIStreamChunk {
  type: "text" | "thinking" | "error" | "done";
  content: string;
  tokensUsed?: number;
}

interface AILog {
  id: string;
  sessionId: string;
  type: AILogType;
  content: string;
  tokenCount?: number;
  model?: string;
  durationMs?: number;
  agentMetadata?: Record<string, unknown>;
  createdAt: string;
}

interface AILogFilter {
  types?: AILogType[];
  startDate?: string;
  endDate?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

interface AIUsageStats {
  inputTokens: number;
  outputTokens: number;
  requestCount: number;
  estimatedCostUsd: number;
  modelBreakdown?: Record<
    string,
    { inputTokens: number; outputTokens: number; requestCount: number }
  >;
}

interface AIAgentProvider {
  readonly name: string;
  createSession(config: AISessionConfig): Promise<AISession>;
  sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse>;
  streamPrompt?(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse>;
  getSessionLogs(sessionId: string, filter?: AILogFilter): Promise<AILog[]>;
  getUsageStats(sessionId: string): Promise<AIUsageStats>;
  configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void>;
  destroySession(sessionId: string): Promise<void>;
  listSessions(): Promise<AISession[]>;
  getSessionStatus(sessionId: string): Promise<AISessionStatus>;
  healthCheck(): Promise<{ ok: boolean; message?: string }>;
  listModels?(): Promise<AIModelInfo[]>;
  cancelRequest?(sessionId: string): Promise<void>;
  getCapabilities?(): AIProviderCapabilities;
  attachFiles?(sessionId: string, files: AIFileAttachment[]): Promise<void>;
  getMode?(): ProviderMode;
  setMode?(mode: ProviderMode): void;
  getSupportedPermissionModes?(mode?: ProviderMode): PermissionMode[];
  getCliLaunchSpec(): {
    binary: string;
    baseArgs?: string[];
    env?: Record<string, string>;
  } | null;
  sdkOneShot(opts: {
    prompt: string;
    model?: string;
    maxTokens?: number;
    extras?: Record<string, unknown>;
  }): Promise<{ text: string; usage?: unknown }>;
}

// Log ingester interface (from ai plugin's service registry)
interface LogIngester {
  append(input: {
    sessionId: string;
    type: AILogType;
    content: string;
    tokenCount?: number;
    model?: string;
    durationMs?: number;
    agentMetadata?: Record<string, unknown>;
  }): unknown;
}

// ── Provider Adapter Interface ──────────────────────────────────────────

interface ProviderAdapter {
  readonly mode: ProviderMode;

  sendPrompt(
    prompt: string,
    config: AISessionConfig,
    _signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }>;

  streamPrompt(
    prompt: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    _signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }>;

  healthCheck(): Promise<{ ok: boolean; message?: string }>;
}

// ── Constants ───────────────────────────────────────────────────────────

const PROVIDER_NAME = "claude";
const CLI_COMMAND = "claude";
/**
 * Resolve CLI binary path with platform-correct extension.
 * On Windows, Bun.spawn calls CreateProcess directly (no PATHEXT), so a bare
 * name won't find `name.exe`/`name.cmd`. Bun.which searches PATH like the shell.
 */
function platformExeName(base: string): string {
  return process.platform === "win32" ? `${base}.exe` : base;
}

/**
 * Resolved on every use, not once at load, so a CLI installed while the
 * agent runs (often into ~/.local/bin or ~/.bun/bin) is found (BOFF-33913).
 */
function cliBin(): string {
  return resolveCli(CLI_COMMAND) ?? platformExeName(CLI_COMMAND);
}

const SIGN_IN_STEP =
  "Sign the Claude CLI in: run `claude` in a terminal on this machine and use /login, or give the agent ANTHROPIC_API_KEY (Settings > AI providers) to use the API instead.";

/**
 * Environment variables that sign the Claude CLI in without a saved login:
 * an OAuth token, or a cloud provider (Bedrock, Vertex AI, Foundry).
 */
const CLI_ENV_AUTH = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
];

/** A confirmed sign-in is remembered for five minutes per binary. */
const SIGNED_IN_TTL_MS = 5 * 60_000;
const signedInAt = new Map<string, number>();

/**
 * Whether the Claude CLI is signed in, from `claude auth status` (JSON with
 * `loggedIn`). Null when it cannot tell (an older CLI without the command,
 * or a check that failed), so readiness does not block on an unknown.
 */
export async function claudeCliSignedIn(
  bin: string,
  host: VendorCliEnv = hostEnv(),
): Promise<boolean | null> {
  if (CLI_ENV_AUTH.some((k) => host.env[k]?.trim())) return true;
  const seen = signedInAt.get(bin);
  if (seen !== undefined && Date.now() - seen < SIGNED_IN_TTL_MS) return true;
  const res = await host.run([bin, "auth", "status"], { timeoutMs: 10_000 });
  const out = res.stdout;
  const start = out.indexOf("{");
  let loggedIn: unknown;
  try {
    loggedIn =
      start >= 0
        ? (JSON.parse(out.slice(start)) as Record<string, unknown>).loggedIn
        : undefined;
  } catch {
    return null;
  }
  if (loggedIn === true) {
    signedInAt.set(bin, Date.now());
    return true;
  }
  signedInAt.delete(bin);
  return loggedIn === false ? false : null;
}

/** Forget remembered sign-ins (after `claude /logout`, and in tests). */
export function forgetClaudeSignIn(): void {
  signedInAt.clear();
}

/** Known Claude CLI failures and what to do (BOFF-33913). */
export const CLAUDE_CLI_ERROR_HINTS: CliErrorHint[] = [
  {
    match:
      /not logged in|please run \/login|invalid api key|OAuth token has expired|authentication_error/i,
    nextStep: SIGN_IN_STEP,
  },
  {
    match: /credit balance is too low|usage limit|rate limit/i,
    nextStep:
      "The Claude account has hit a usage or billing limit; check it in the Claude Console (https://platform.claude.com) or on claude.ai, or wait and retry.",
  },
  {
    match: /could not be started|not found in \$PATH|ENOENT/i,
    nextStep:
      "Install it with `vibe ai install claude` (or Plugins > Claude > Prerequisites).",
  },
];

const DISPLAY_NAME = "Claude";
const DEFAULT_MODEL = "claude-sonnet-5-6";
const DEFAULT_MAX_TOKENS = 8192;
const API_PREFIX = `/api/ai-${PROVIDER_NAME}`;
const SUPPORTED_MODES: ProviderMode[] = ["sdk", "cli"];
const CLI_NPM_PACKAGE = "@anthropic-ai/claude-code";

/**
 * Fallback model list, used when the Models API cannot be asked (CLI sign-in
 * without an API key, or the request fails). IDs, context windows, output
 * limits and prices are taken from Anthropic's models overview
 * (https://platform.claude.com/docs/en/models/overview), checked 2026-12-27.
 */
const CLAUDE_MODELS: AIModelInfo[] = [
  {
    id: "claude-sonnet-5-6",
    name: "Claude Sonnet 5.6",
    provider: PROVIDER_NAME,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsVision: true,
    supportsStreaming: true,
    inputPricePerMToken: 2.0,
    outputPricePerMToken: 10.0,
  },
  {
    id: "claude-opus-5-6",
    name: "Claude Opus 5.6",
    provider: PROVIDER_NAME,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsVision: true,
    supportsStreaming: true,
    inputPricePerMToken: 4.0,
    outputPricePerMToken: 20.0,
  },
  {
    id: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    provider: PROVIDER_NAME,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsVision: true,
    supportsStreaming: true,
    inputPricePerMToken: 0.1,
    outputPricePerMToken: 0.5,
  },
  {
    id: "claude-fable-5-2",
    name: "Claude Fable 5.2",
    provider: PROVIDER_NAME,
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsVision: true,
    supportsStreaming: true,
    inputPricePerMToken: 8.0,
    outputPricePerMToken: 40.0,
  },
];

/**
 * Base prices (USD per million input and output tokens) of models the API
 * still serves, from the same overview page. The Models API does not report
 * prices, so this table fills them in and keeps cost estimates right for
 * sessions that were created with an older model.
 */
const CLAUDE_PRICES: Record<string, [number, number]> = {
  "claude-fable-5-2": [8, 40],
  "claude-mythos-5-2": [8, 40],
  "claude-fable-5-1": [10, 50],
  "claude-mythos-5-1": [10, 50],
  "claude-fable-5": [10, 50],
  "claude-mythos-5": [10, 50],
  "claude-opus-5-6": [4, 20],
  "claude-opus-5-5": [4, 20],
  "claude-opus-5": [5, 25],
  "claude-opus-4-8": [5, 25],
  "claude-opus-4-7": [5, 25],
  "claude-opus-4-6": [5, 25],
  "claude-opus-4-5": [5, 25],
  "claude-sonnet-5-6": [2, 10],
  "claude-sonnet-5-5": [2, 10],
  "claude-sonnet-5": [2, 10],
  "claude-sonnet-4-6": [3, 15],
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-haiku-4-5": [1, 5],
};

/** Price of a model ID, dated snapshots included ("claude-haiku-4-5-20251001"). */
export function claudeModelPrice(id: string): [number, number] | undefined {
  return CLAUDE_PRICES[id] ?? CLAUDE_PRICES[id.replace(/-\d{8}$/, "")];
}

/** One entry of the Models API list (GET /v1/models). */
export interface AnthropicModelEntry {
  id: string;
  display_name?: string;
  max_input_tokens?: number | null;
  max_tokens?: number | null;
}

/** How long a model list from the Models API is reused. */
const MODEL_LIST_TTL_MS = 10 * 60_000;
/** The Models API request gives up after this long and the fallback is used. */
const MODEL_LIST_TIMEOUT_MS = 10_000;

/** Turn Models API entries into the provider's model list. */
export function claudeModelsFromApi(
  entries: AnthropicModelEntry[],
): AIModelInfo[] {
  const fallback = new Map(CLAUDE_MODELS.map((m) => [m.id, m]));
  const seen = new Set<string>();
  const out: AIModelInfo[] = [];
  for (const e of entries) {
    if (typeof e?.id !== "string" || !e.id.startsWith("claude-")) continue;
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const known = fallback.get(e.id);
    const price = claudeModelPrice(e.id);
    out.push({
      id: e.id,
      name: e.display_name?.trim() || known?.name || e.id,
      provider: PROVIDER_NAME,
      contextWindow: e.max_input_tokens ?? known?.contextWindow ?? 200_000,
      maxOutputTokens: e.max_tokens ?? known?.maxOutputTokens ?? 64_000,
      supportsVision: true,
      supportsStreaming: true,
      inputPricePerMToken: price?.[0] ?? 0,
      outputPricePerMToken: price?.[1] ?? 0,
    });
  }
  return out;
}

/** A Claude API failure in plain words, with a code and what to do. */
export class ClaudeApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly nextStep: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ClaudeApiError";
  }
}

const CONSOLE_URL = "https://platform.claude.com";

/** The status, error type and message of an Anthropic SDK error. */
function apiErrorParts(err: unknown): {
  status?: number;
  type?: string;
  message: string;
} {
  const e = (err ?? {}) as Record<string, unknown>;
  const status = typeof e.status === "number" ? e.status : undefined;
  // The SDK keeps the parsed body on `error`: {type:"error", error:{type, message}}.
  let body = e.error as Record<string, unknown> | undefined;
  let raw = err instanceof Error ? err.message : String(err ?? "");
  if (!body || typeof body !== "object") {
    // Without a parsed body the message is "<status> {json}": read the JSON.
    const start = raw.indexOf("{");
    if (start >= 0) {
      try {
        body = JSON.parse(raw.slice(start)) as Record<string, unknown>;
      } catch {
        body = undefined;
      }
    }
  }
  const inner = (body?.error ?? body) as Record<string, unknown> | undefined;
  const type = typeof inner?.type === "string" ? inner.type : undefined;
  if (typeof inner?.message === "string" && inner.message.trim()) {
    raw = inner.message.trim();
  }
  return { status, type: type === "error" ? undefined : type, message: raw };
}

/**
 * Turn an Anthropic API failure into a plain message. The SDK's own message
 * for these is the raw JSON body (`400 {"type":"error",...}`), which the app
 * used to show as it was (BOFF-25808).
 */
export function describeClaudeApiError(err: unknown): Error {
  if (err instanceof ClaudeApiError) return err;
  const { status, type, message } = apiErrorParts(err);
  if (status === undefined && type === undefined) {
    return err instanceof Error ? err : new Error(message);
  }
  if (/credit balance/i.test(message) || type === "billing_error") {
    return new ClaudeApiError(
      "Claude could not answer: the Anthropic account for this API key has no credit left.",
      "CREDIT_EXHAUSTED",
      `Add credit under Plans & Billing in the Claude Console (${CONSOLE_URL}), or remove the API key and sign the Claude CLI in to use a Claude subscription.`,
      status,
    );
  }
  if (status === 401 || type === "authentication_error") {
    return new ClaudeApiError(
      "Claude could not answer: the Anthropic API key was not accepted.",
      "INVALID_CREDENTIAL",
      `Check the key in Settings > AI providers, or create a new one in the Claude Console (${CONSOLE_URL}).`,
      status,
    );
  }
  if (status === 403 || type === "permission_error") {
    return new ClaudeApiError(
      "Claude could not answer: this API key is not allowed to use the chosen model.",
      "PERMISSION_DENIED",
      `Pick another model, or check the key's workspace settings in the Claude Console (${CONSOLE_URL}).`,
      status,
    );
  }
  if (status === 404 || type === "not_found_error") {
    return new ClaudeApiError(
      `Claude could not answer: ${message}`,
      "MODEL_NOT_FOUND",
      "Pick another model from the list; it shows the models this key can use.",
      status,
    );
  }
  if (status === 429 || type === "rate_limit_error") {
    return new ClaudeApiError(
      "Claude could not answer: the Anthropic account has hit a rate or spend limit.",
      "RATE_LIMITED",
      `Wait a minute and try again, or check the limits in the Claude Console (${CONSOLE_URL}).`,
      status,
    );
  }
  if (status === 529 || type === "overloaded_error") {
    return new ClaudeApiError(
      "Claude could not answer: the Claude API is busy right now.",
      "PROVIDER_OVERLOADED",
      "Try again in a moment.",
      status,
    );
  }
  return new ClaudeApiError(
    `Claude could not answer: ${message}`,
    "PROVIDER_ERROR",
    status !== undefined && status >= 500
      ? "Try again in a moment."
      : "Check the prompt and the model, then try again.",
    status,
  );
}

/** The error of a request that was stopped (Stop in the app, a deleted session). */
const REQUEST_CANCELLED = "Request cancelled";

// ── SDK Adapter ─────────────────────────────────────────────────────────

/** Anthropic SDK type aliases to avoid importing at module level */
interface AnthropicClient {
  messages: {
    create(
      params: Record<string, unknown>,
      options?: { signal?: AbortSignal },
    ): Promise<AnthropicResponse>;
    stream(
      params: Record<string, unknown>,
      options?: { signal?: AbortSignal },
    ): AnthropicStream;
  };
  models?: {
    list(
      params?: { limit?: number },
      options?: { timeout?: number; maxRetries?: number },
    ): AsyncIterable<AnthropicModelEntry>;
  };
}

interface AnthropicResponse {
  content: Array<{ type: string; text?: string }>;
  model: string;
  usage: { input_tokens: number; output_tokens: number };
}

interface AnthropicStream {
  on(event: "text", cb: (text: string) => void): AnthropicStream;
  on(event: "error", cb: (err: Error) => void): AnthropicStream;
  finalMessage(): Promise<AnthropicResponse>;
}

type ClaudeAuth =
  { type: "apiKey"; value: string } | { type: "authToken"; value: string };
type ClaudeAuthResolver = () => Promise<ClaudeAuth | undefined>;

class ClaudeSdkAdapter implements ProviderAdapter {
  readonly mode: ProviderMode = "sdk";
  private client: AnthropicClient | null = null;
  private resolveAuth: ClaudeAuthResolver;

  constructor(resolveAuth: ClaudeAuthResolver) {
    this.resolveAuth = resolveAuth;
  }

  private async getClient(): Promise<AnthropicClient> {
    if (this.client) return this.client;

    const auth = await this.resolveAuth();
    if (!auth) {
      throw new Error(
        "Claude SDK auth is not configured. Set ANTHROPIC_API_KEY or " +
          "ANTHROPIC_AUTH_TOKEN, or store either key in agent config " +
          "(e.g. POST /api/config { key: 'ANTHROPIC_AUTH_TOKEN', value: '...' }).",
      );
    }

    let mod: unknown;
    try {
      mod = await import("@anthropic-ai/sdk");
    } catch {
      throw new Error(
        "Failed to load @anthropic-ai/sdk. Install it with: bun add @anthropic-ai/sdk",
      );
    }

    const m = mod as { default?: unknown };
    const Anthropic = (m.default ?? mod) as new (
      opts: { apiKey: string } | { authToken: string },
    ) => AnthropicClient;
    this.client = new Anthropic(
      auth.type === "apiKey"
        ? { apiKey: auth.value }
        : { authToken: auth.value },
    );
    return this.client;
  }

  async sendPrompt(
    prompt: string,
    config: AISessionConfig,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    if (signal?.aborted) throw new Error(REQUEST_CANCELLED);
    const client = await this.getClient();
    const startTime = Date.now();
    const model = config.model || DEFAULT_MODEL;

    const params: Record<string, unknown> = {
      model,
      max_tokens: config.maxTokens || DEFAULT_MAX_TOKENS,
      messages: [{ role: "user", content: prompt }],
    };

    if (config.systemPrompt) {
      params["system"] = [{ type: "text", text: config.systemPrompt }];
    }

    let response: AnthropicResponse;
    try {
      // Stop in the app or a deleted session aborts the HTTP request, so
      // the API stops writing (and charging for) an answer nobody waits for.
      response = await client.messages.create(
        params,
        signal ? { signal } : undefined,
      );
    } catch (err) {
      if (signal?.aborted) throw new Error(REQUEST_CANCELLED, { cause: err });
      throw describeClaudeApiError(err);
    }
    const durationMs = Date.now() - startTime;

    const content = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");

    return {
      content,
      model: response.model,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      durationMs,
      metadata: { provider: PROVIDER_NAME, mode: "sdk" },
    };
  }

  async streamPrompt(
    prompt: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    if (signal?.aborted) throw new Error(REQUEST_CANCELLED);
    const client = await this.getClient();
    const startTime = Date.now();
    const model = config.model || DEFAULT_MODEL;

    const params: Record<string, unknown> = {
      model,
      max_tokens: config.maxTokens || DEFAULT_MAX_TOKENS,
      messages: [{ role: "user", content: prompt }],
    };

    if (config.systemPrompt) {
      params["system"] = [{ type: "text", text: config.systemPrompt }];
    }

    // The signal aborts the stream's HTTP request (Stop, a deleted session).
    const stream = client.messages.stream(
      params,
      signal ? { signal } : undefined,
    );

    stream.on("text", (text: string) => {
      if (!signal?.aborted) onChunk({ type: "text", content: text });
    });

    stream.on("error", (err: Error) => {
      if (signal?.aborted) return;
      onChunk({ type: "error", content: describeClaudeApiError(err).message });
    });

    let finalMessage: AnthropicResponse;
    try {
      finalMessage = await stream.finalMessage();
    } catch (err) {
      if (signal?.aborted) throw new Error(REQUEST_CANCELLED, { cause: err });
      throw describeClaudeApiError(err);
    }
    if (signal?.aborted) throw new Error(REQUEST_CANCELLED);
    const durationMs = Date.now() - startTime;

    onChunk({ type: "done", content: "" });

    const content = finalMessage.content
      .filter((block) => block.type === "text")
      .map((block) => block.text ?? "")
      .join("");

    return {
      content,
      model: finalMessage.model,
      inputTokens: finalMessage.usage.input_tokens,
      outputTokens: finalMessage.usage.output_tokens,
      durationMs,
      metadata: { provider: PROVIDER_NAME, mode: "sdk" },
    };
  }

  /**
   * The models this key can use, from the Models API (GET /v1/models).
   * Throws when the list cannot be read; the caller falls back.
   */
  async listModels(): Promise<AIModelInfo[]> {
    const client = await this.getClient();
    if (!client.models?.list) throw new Error("Models API not available");
    const entries: AnthropicModelEntry[] = [];
    for await (const entry of client.models.list(
      { limit: 100 },
      { timeout: MODEL_LIST_TIMEOUT_MS, maxRetries: 1 },
    )) {
      entries.push(entry);
      if (entries.length >= 500) break;
    }
    const models = claudeModelsFromApi(entries);
    if (models.length === 0) throw new Error("Models API returned no models");
    return models;
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    try {
      await this.getClient();
      return {
        ok: true,
        message: `${DISPLAY_NAME} SDK ready (API key configured)`,
      };
    } catch (err) {
      return {
        ok: false,
        message:
          err instanceof Error ? err.message : "SDK initialization failed",
      };
    }
  }
}

// ── CLI Adapter ─────────────────────────────────────────────────────────

/**
 * Map the provider-agnostic permission mode to Claude Code CLI flags.
 * Targets the `@anthropic-ai/claude-code` CLI (`claude --help` → --permission-mode:
 * plan | acceptEdits | bypassPermissions). `--permission-mode` is supported since
 * claude-code 0.2.x and is now emitted on every CLI invocation — older installs
 * that predate the flag would reject it (document/pin the minimum CLI version).
 * Unknown/undefined falls back to the safe default (acceptEdits) — never the
 * most-permissive level — and warns so the silent degrade is diagnosable.
 */
export function permissionFlags(mode: PermissionMode | undefined): string[] {
  switch (mode) {
    case "plan":
      return ["--permission-mode", "plan"];
    case "fullAuto":
      return ["--permission-mode", "bypassPermissions"];
    case "acceptEdits":
      return ["--permission-mode", "acceptEdits"];
    default:
      if (mode !== undefined) {
        console.warn(
          `[claude] Unknown permissionMode "${mode}", falling back to acceptEdits`,
        );
      }
      return ["--permission-mode", "acceptEdits"];
  }
}

/**
 * A session config without the settings that are set per prompt only
 * (`additionalDirectories`). Those come from the prompt's own attachment
 * contexts, never from a stored or client-supplied session config.
 */
export function withoutPromptOnlySettings<T extends object>(config: T): T {
  if (!("additionalDirectories" in config)) return config;
  const copy: T = { ...config };
  // The key is known to be present (checked above); the cast only lets
  // `delete` name it on a generic object type.
  delete (copy as { additionalDirectories?: unknown }).additionalDirectories;
  return copy;
}

/** A usable `mcpConfig` from a session config, or `undefined`. */
export function sessionMcpConfig(config: {
  mcpConfig?: unknown;
}): McpConfig | undefined {
  const raw = config.mcpConfig;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const servers = (raw as { mcpServers?: unknown }).mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    return undefined;
  }
  return { mcpServers: servers as Record<string, unknown> };
}

/**
 * Folders holding files attached to this prompt (`file` contexts from
 * vibe-plugin-ai carry `metadata.directory`). Claude Code reads only inside
 * its working directory and the folders passed with `--add-dir`.
 */
export function attachmentDirectories(context?: AIContext[]): string[] {
  const dirs = new Set<string>();
  for (const c of context ?? []) {
    if (c.type !== "file") continue;
    const dir = c.metadata?.["directory"];
    if (typeof dir === "string" && dir && isAbsolute(dir)) dirs.add(dir);
  }
  return [...dirs];
}

/**
 * Claude Code CLI arguments for one prompt. The session's system prompt is
 * passed as a file (`--system-prompt-file`, see writePrivateFile), never as
 * text: process arguments are readable by every local user of the machine
 * (BOFF-36880). Without `systemPromptPath` no system prompt flag is added.
 */
export function buildClaudeCliArgs(
  config: AISessionConfig,
  mcpConfigPath?: string,
  systemPromptPath?: string,
): string[] {
  const args: string[] = [];
  if (config.model) args.push("--model", config.model);
  if (config.maxTokens) args.push("--max-tokens", String(config.maxTokens));
  if (systemPromptPath) args.push("--system-prompt-file", systemPromptPath);
  args.push(...permissionFlags(config.permissionMode));
  for (const dir of config.additionalDirectories ?? []) {
    args.push("--add-dir", dir);
  }
  if (mcpConfigPath) {
    args.push("--mcp-config", mcpConfigPath, "--strict-mcp-config");
  }
  // Prompt delivered on stdin (see sendPrompt) to avoid CLI flag-parsing
  // issues with leading dashes and ARG_MAX on long histories.
  args.push("--print");
  return args;
}

/**
 * Write the session's MCP servers to a private temporary file for
 * `--mcp-config`. A file, not an inline JSON argument, because server
 * definitions can hold tokens in `env` and process arguments are visible
 * to other users of the machine. Returns the path and a cleanup function.
 */
export function writeMcpConfigFile(mcpConfig: McpConfig): {
  path: string;
  cleanup: () => void;
} {
  return writePrivateFile(
    "vibe-claude-mcp-",
    "mcp-config.json",
    JSON.stringify(mcpConfig),
  );
}

/**
 * Write `content` to a file only the agent's user can read: mode 0600, in
 * a new folder that `mkdtemp` creates with mode 0700. `cleanup` removes the
 * folder. On Windows the modes do not apply; the file is in the temp folder
 * of the account the agent runs as.
 */
export function writePrivateFile(
  prefix: string,
  name: string,
  content: string,
): { path: string; cleanup: () => void } {
  // A plain file name only, so the file stays inside the folder cleanup()
  // removes.
  if (!name || basename(name) !== name || name === "." || name === "..") {
    throw new Error(`writePrivateFile needs a plain file name, got "${name}"`);
  }
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = join(dir, name);
  try {
    writeFileSync(path, content, { mode: 0o600, flag: "wx" });
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return {
    path,
    // Never throws, so one failed removal (a locked file on Windows) does
    // not stop the removal of the run's other private files.
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best effort: the folder is private to the agent's user */
      }
    },
  };
}

class ClaudeCliAdapter implements ProviderAdapter {
  readonly mode: ProviderMode = "cli";

  async sendPrompt(
    prompt: string,
    config: AISessionConfig,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    if (signal?.aborted) throw new Error(REQUEST_CANCELLED);
    const startTime = Date.now();
    const mcpConfig = sessionMcpConfig(config);
    let mcpFile: { path: string; cleanup: () => void } | null = null;
    let systemPromptFile: { path: string; cleanup: () => void } | null = null;

    let stdout = "";
    let stderr: string;
    let exitCode: number | null = null;
    let onAbort: (() => void) | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs =
      (config.providerConfig?.["timeoutMs"] as number) || 300_000;
    try {
      // Created inside the try, so the finally removes whichever exists.
      mcpFile = mcpConfig ? writeMcpConfigFile(mcpConfig) : null;
      systemPromptFile = config.systemPrompt
        ? writePrivateFile(
            "vibe-claude-system-",
            "system-prompt.txt",
            config.systemPrompt,
          )
        : null;
      const args = buildClaudeCliArgs(
        config,
        mcpFile?.path,
        systemPromptFile?.path,
      );
      const proc = Bun.spawn([cliBin(), ...args], {
        stdin: new TextEncoder().encode(prompt),
        stdout: "pipe",
        stderr: "pipe",
        cwd: config.workingDirectory || process.cwd(),
        timeout: timeoutMs,
      });
      // Stop in the app, a deleted session or a stopped plugin ends the CLI,
      // so no claude process keeps running (and possibly editing files)
      // after nobody waits for its answer: SIGTERM, then SIGKILL.
      onAbort = (): void => {
        proc.kill("SIGTERM");
        killTimer ??= setTimeout(() => proc.kill("SIGKILL"), KILL_GRACE_MS);
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });

      stdout = await new Response(proc.stdout).text();
      stderr = await new Response(proc.stderr).text();
      exitCode = await proc.exited;
    } catch (err) {
      stderr = `claude could not be started (${err instanceof Error ? err.message : String(err)}).`;
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      if (killTimer) clearTimeout(killTimer);
      mcpFile?.cleanup();
      systemPromptFile?.cleanup();
    }
    const durationMs = Date.now() - startTime;
    if (signal?.aborted) throw new Error(REQUEST_CANCELLED);

    // A non-zero exit is an error even with output: "Not logged in ·
    // Please run /login" used to come back as the model's answer.
    if (exitCode !== 0) {
      throw new Error(
        cliFailureMessage(
          `${DISPLAY_NAME} CLI`,
          {
            exitCode,
            stdout,
            stderr,
            timedOut: exitCode === null && durationMs >= timeoutMs,
          },
          CLAUDE_CLI_ERROR_HINTS,
          timeoutMs,
        ),
      );
    }

    const content = stdout.trim() || stderr.trim();
    // CLI does not provide real token counts; approximate from character lengths
    const inputTokens = Math.ceil(prompt.length / 4);
    const outputTokens = Math.ceil(content.length / 4);
    const model = config.model || DEFAULT_MODEL;

    return {
      content,
      model,
      inputTokens,
      outputTokens,
      durationMs,
      metadata: { exitCode, provider: PROVIDER_NAME, mode: "cli" },
    };
  }

  async streamPrompt(
    prompt: string,
    config: AISessionConfig,
    onChunk: (chunk: AIStreamChunk) => void,
    signal?: AbortSignal,
  ): Promise<{
    content: string;
    model: string;
    inputTokens: number;
    outputTokens: number;
    durationMs: number;
    metadata?: Record<string, unknown>;
  }> {
    // CLI does not support true streaming; run full prompt then emit chunks
    const result = await this.sendPrompt(prompt, config, signal);
    onChunk({ type: "text", content: result.content });
    onChunk({ type: "done", content: "" });
    return result;
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    if (!resolveCli(CLI_COMMAND))
      return {
        ok: false,
        message: `${DISPLAY_NAME} CLI not installed or not in PATH`,
      };
    const version = await getCliVersion();
    return version
      ? { ok: true, message: `${DISPLAY_NAME} CLI ${version}` }
      : { ok: false, message: `${DISPLAY_NAME} CLI not available` };
  }
}

// ── Provider Implementation ─────────────────────────────────────────────

interface ManagedSession {
  id: string;
  config: AISessionConfig;
  status: AISessionStatus;
  stats: AIUsageStats;
  abortController: AbortController | null;
  files: AIFileAttachment[];
  createdAt: string;
  updatedAt: string;
}

class ClaudeProvider implements AIAgentProvider {
  readonly name = PROVIDER_NAME;
  private sessions = new Map<string, ManagedSession>();
  private logIngester: LogIngester | null = null;
  private hostServices: HostServices | null = null;
  private logger: BoundLogger | null = null;
  private activeMode: ProviderMode | null = null;
  private adapter: ProviderAdapter | null = null;
  private cachedApiKey: string | undefined;
  private modelCache: {
    at: number;
    auth: string;
    models: AIModelInfo[];
  } | null = null;
  private cachedAuthToken: string | undefined;

  setHostServices(hs: HostServices): void {
    this.hostServices = hs;
    this.logger = new BoundLogger(hs.logger, `${PROVIDER_NAME}-provider`);
    const registry = new ProviderRegistry(hs);
    this.logIngester =
      registry.getProvider<LogIngester>("ai", "log-ingester") ?? null;

    // Warm the cache so detectMode() can see DB-stored credentials.
    void Promise.all([
      Promise.resolve(hs.getConfig?.("ANTHROPIC_API_KEY")),
      Promise.resolve(hs.getConfig?.("ANTHROPIC_AUTH_TOKEN")),
    ])
      .then(([apiKey, authToken]) => {
        const trimmedApiKey = apiKey?.trim();
        const trimmedAuthToken = authToken?.trim();
        if (trimmedApiKey) this.cachedApiKey = trimmedApiKey;
        if (trimmedAuthToken) this.cachedAuthToken = trimmedAuthToken;
      })
      .catch(() => {});
  }

  dispose(): void {
    // A stopped or reloaded plugin ends every running request, so no CLI
    // process outlives it.
    for (const session of this.sessions.values()) {
      session.abortController?.abort();
    }
    this.sessions.clear();
    this.cachedApiKey = undefined;
    this.cachedAuthToken = undefined;
    this.modelCache = null;
    this.adapter = null;
    this.activeMode = null;
    this.hostServices = null;
    this.logIngester = null;
    this.logger = null;
  }

  getSupportedModes(): ProviderMode[] {
    return [...SUPPORTED_MODES];
  }

  getSupportedPermissionModes(mode?: ProviderMode): PermissionMode[] {
    const targetMode = mode ?? this.getMode();
    return targetMode === "cli" ? [...CLI_SUPPORTED_PERMISSION_MODES] : [];
  }

  getDisplayName(): string {
    return DISPLAY_NAME;
  }

  getPrereqApiPrefix(): string {
    return API_PREFIX;
  }

  /** Machine view used to find the CLI (replaced in tests). */
  private vendorHost: () => VendorCliEnv = hostEnv;

  /**
   * Readiness for the provider picker and `vibe ai list` (BOFF-33913): an
   * API key or auth token makes the SDK mode usable; otherwise the Claude
   * CLI has to be installed and signed in (`claude auth status`).
   */
  async getReadiness(): Promise<{
    installed: boolean;
    ready: boolean;
    version?: string;
    message: string;
    nextStep?: string;
  }> {
    const auth = await this.resolveAuth().catch(() => undefined);
    const host = this.vendorHost();
    const version = await cliVersion(CLI_COMMAND, host);
    if (auth) {
      return {
        installed: true,
        ready: true,
        ...(version ? { version } : {}),
        message: `${DISPLAY_NAME} API (${auth.type === "apiKey" ? "API key" : "auth token"} configured)`,
      };
    }
    const bin = version ? resolveCli(CLI_COMMAND, host) : null;
    if (version && bin) {
      if ((await claudeCliSignedIn(bin, host)) === false) {
        return {
          installed: true,
          ready: false,
          version,
          message: `${DISPLAY_NAME} CLI ${version} is installed but not signed in.`,
          nextStep: SIGN_IN_STEP,
        };
      }
      return {
        installed: true,
        ready: true,
        version,
        message: `${DISPLAY_NAME} CLI ${version}`,
      };
    }
    return {
      installed: false,
      ready: false,
      message: `${DISPLAY_NAME} CLI not found and no ANTHROPIC_API_KEY is set.`,
      nextStep:
        "Run `vibe ai install claude` and sign in with `claude` then /login, or give the agent ANTHROPIC_API_KEY (Settings > AI providers).",
    };
  }

  private async resolveAuth(): Promise<ClaudeAuth | undefined> {
    const envApiKey = process.env["ANTHROPIC_API_KEY"]?.trim();
    if (envApiKey) return { type: "apiKey", value: envApiKey };

    const envAuthToken = process.env["ANTHROPIC_AUTH_TOKEN"]?.trim();
    if (envAuthToken) return { type: "authToken", value: envAuthToken };

    if (this.cachedApiKey) return { type: "apiKey", value: this.cachedApiKey };
    if (this.cachedAuthToken) {
      return { type: "authToken", value: this.cachedAuthToken };
    }

    if (this.hostServices?.getConfig) {
      try {
        const apiKey = (
          await this.hostServices.getConfig("ANTHROPIC_API_KEY")
        )?.trim();
        if (apiKey) {
          this.cachedApiKey = apiKey;
          return { type: "apiKey", value: apiKey };
        }

        const authToken = (
          await this.hostServices.getConfig("ANTHROPIC_AUTH_TOKEN")
        )?.trim();
        if (authToken) {
          this.cachedAuthToken = authToken;
          return { type: "authToken", value: authToken };
        }
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  // ── Mode Management ──────────────────────────────────────────────────

  getMode(): ProviderMode {
    if (this.activeMode) return this.activeMode;
    return this.detectMode();
  }

  setMode(mode: ProviderMode): void {
    if (!SUPPORTED_MODES.includes(mode)) {
      throw new Error(`${DISPLAY_NAME} does not support ${mode} mode`);
    }
    this.activeMode = mode;
    this.adapter = null; // Force re-creation on next use
    this.log("info", `Mode explicitly set to: ${mode}`);
  }

  private detectMode(): ProviderMode {
    if (
      process.env["ANTHROPIC_API_KEY"]?.trim() ||
      process.env["ANTHROPIC_AUTH_TOKEN"]?.trim() ||
      this.cachedApiKey ||
      this.cachedAuthToken
    ) {
      return "sdk";
    }

    try {
      // Cross-platform binary discovery via Bun.which (handles PATHEXT on Windows).
      if (Bun.which(CLI_COMMAND, { PATH: process.env.PATH })) return "cli";
    } catch {
      // CLI not found
    }

    // Default to SDK mode; healthCheck will report the actual failure
    return "sdk";
  }

  private getAdapter(): ProviderAdapter {
    if (this.adapter) return this.adapter;

    const mode = this.getMode();
    this.adapter =
      mode === "sdk"
        ? new ClaudeSdkAdapter(() => this.resolveAuth())
        : new ClaudeCliAdapter();
    this.activeMode = mode;
    this.log("info", `Adapter initialized in ${mode} mode`);
    return this.adapter;
  }

  // ── Session Management ───────────────────────────────────────────────

  async createSession(config: AISessionConfig): Promise<AISession> {
    if (
      config.permissionMode !== undefined &&
      !(CLI_SUPPORTED_PERMISSION_MODES as readonly string[]).includes(
        config.permissionMode,
      )
    ) {
      throw new Error(
        `Claude does not support permissionMode '${String(config.permissionMode)}'. Supported CLI modes: ${CLI_SUPPORTED_PERMISSION_MODES.join(", ")}.`,
      );
    }
    const id =
      (config.providerConfig?.["sessionId"] as string) || crypto.randomUUID();
    const now = new Date().toISOString();

    // If session already exists in memory, return it
    const existing = this.sessions.get(id);
    if (existing) {
      existing.status = "active";
      existing.updatedAt = now;
      return this.toAISession(existing);
    }

    const session: ManagedSession = {
      id,
      config: withoutPromptOnlySettings(config),
      status: "active",
      stats: {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      },
      abortController: null,
      files: [],
      createdAt: now,
      updatedAt: now,
    };

    this.sessions.set(id, session);
    this.log("info", `Session created: ${id} (${config.name})`);

    return this.toAISession(session);
  }

  async sendPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
  ): Promise<AIResponse> {
    const session = this.getSession(sessionId);
    session.status = "processing";
    session.updatedAt = new Date().toISOString();

    const abortController = new AbortController();
    session.abortController = abortController;

    const fullPrompt = this.buildFullPrompt(prompt, context, session.files);
    const promptConfig = this.promptConfig(session.config, context);

    this.logIngester?.append({
      sessionId,
      type: "input",
      content: prompt,
    });

    try {
      const adapter = this.getAdapter();
      const result = await adapter.sendPrompt(
        fullPrompt,
        promptConfig,
        abortController.signal,
      );

      this.updateSessionStats(session, result.inputTokens, result.outputTokens);

      this.logIngester?.append({
        sessionId,
        type: "output",
        content: result.content,
        tokenCount: result.outputTokens,
        model: result.model,
        durationMs: result.durationMs,
      });

      return {
        content: result.content,
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: result.durationMs,
        metadata: result.metadata,
      };
    } catch (err) {
      this.settleFailedRequest(session, abortController.signal.aborted);

      const errorMsg = err instanceof Error ? err.message : "Unknown error";
      this.logIngester?.append({
        sessionId,
        type: "error",
        content: errorMsg,
      });

      throw err;
    } finally {
      // Only this request's controller: a newer request keeps its own.
      if (session.abortController === abortController)
        session.abortController = null;
    }
  }

  async streamPrompt(
    sessionId: string,
    prompt: string,
    context?: AIContext[],
    onChunk?: (chunk: AIStreamChunk) => void,
  ): Promise<AIResponse> {
    const session = this.getSession(sessionId);
    session.status = "processing";
    session.updatedAt = new Date().toISOString();

    const abortController = new AbortController();
    session.abortController = abortController;

    const fullPrompt = this.buildFullPrompt(prompt, context, session.files);
    const promptConfig = this.promptConfig(session.config, context);

    this.logIngester?.append({
      sessionId,
      type: "input",
      content: prompt,
    });

    try {
      const adapter = this.getAdapter();
      const chunkHandler = onChunk ?? ((_c: AIStreamChunk) => {});

      const result = await adapter.streamPrompt(
        fullPrompt,
        promptConfig,
        chunkHandler,
        abortController.signal,
      );

      this.updateSessionStats(session, result.inputTokens, result.outputTokens);

      this.logIngester?.append({
        sessionId,
        type: "output",
        content: result.content,
        tokenCount: result.outputTokens,
        model: result.model,
        durationMs: result.durationMs,
      });

      return {
        content: result.content,
        model: result.model,
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        durationMs: result.durationMs,
        metadata: result.metadata,
      };
    } catch (err) {
      this.settleFailedRequest(session, abortController.signal.aborted);

      const errorMsg = err instanceof Error ? err.message : "Unknown error";
      this.logIngester?.append({
        sessionId,
        type: "error",
        content: errorMsg,
      });

      throw err;
    } finally {
      // Only this request's controller: a newer request keeps its own.
      if (session.abortController === abortController)
        session.abortController = null;
    }
  }

  /**
   * The session state after a failed request: a stopped request leaves the
   * session usable, and a session that was ended meanwhile stays terminated.
   */
  private settleFailedRequest(session: ManagedSession, stopped: boolean): void {
    if (session.status !== "terminated")
      session.status = stopped ? "active" : "error";
    session.updatedAt = new Date().toISOString();
  }

  // ── Extended Methods ─────────────────────────────────────────────────

  /**
   * With an API key or auth token, the models the key can use, from the
   * Models API (reused for ten minutes). Otherwise, or when that request
   * fails, the short fallback list checked against Anthropic's docs.
   */
  async listModels(): Promise<AIModelInfo[]> {
    const now = Date.now();
    const auth = await this.resolveAuth().catch(() => undefined);
    if (auth) {
      const cached = this.modelCache;
      // Reused only for the same credential, so a new key gets its own list.
      if (
        cached &&
        cached.auth === auth.value &&
        now - cached.at < MODEL_LIST_TTL_MS
      ) {
        return [...cached.models];
      }
      try {
        const models = await new ClaudeSdkAdapter(
          async () => auth,
        ).listModels();
        this.modelCache = { at: now, auth: auth.value, models };
        return [...models];
      } catch (err) {
        this.log(
          "info",
          `Model list from the Claude API failed, using the built-in list: ${describeClaudeApiError(err).message}`,
        );
      }
    }
    return [...CLAUDE_MODELS];
  }

  async cancelRequest(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);

    if (session.abortController) {
      session.abortController.abort();
      session.abortController = null;
      session.status = "active";
      session.updatedAt = new Date().toISOString();
      this.log("info", `Request cancelled for session: ${sessionId}`);
    }
  }

  getCapabilities(): AIProviderCapabilities {
    const mode = this.getMode();
    return {
      streaming: mode === "sdk",
      vision: mode === "sdk",
      fileAttachments: true,
      toolUse: false,
      // Per-session MCP selection is applied through --mcp-config, which
      // only the CLI has (BOFF-25852).
      mcpSupport: mode === "cli",
      mcpSupportedModes: ["cli"],
      voiceMode: false,
      cancelSupport: mode === "sdk",
      modelListing: true,
      supportedPermissionModes: this.getSupportedPermissionModes(mode),
    };
  }

  async attachFiles(
    sessionId: string,
    files: AIFileAttachment[],
  ): Promise<void> {
    const session = this.getSession(sessionId);
    session.files.push(...files);
    session.updatedAt = new Date().toISOString();
    this.log(
      "debug",
      `Attached ${files.length} file(s) to session ${sessionId}`,
    );
  }

  // ── Standard Methods ─────────────────────────────────────────────────

  async getSessionLogs(
    _sessionId: string,
    _filter?: AILogFilter,
  ): Promise<AILog[]> {
    return [];
  }

  async getUsageStats(sessionId: string): Promise<AIUsageStats> {
    const session = this.sessions.get(sessionId);
    return (
      session?.stats ?? {
        inputTokens: 0,
        outputTokens: 0,
        requestCount: 0,
        estimatedCostUsd: 0,
      }
    );
  }

  async configureSession(
    sessionId: string,
    config: Partial<AISessionConfig>,
  ): Promise<void> {
    const session = this.getSession(sessionId);
    if (
      config.permissionMode !== undefined &&
      !(CLI_SUPPORTED_PERMISSION_MODES as readonly string[]).includes(
        config.permissionMode,
      )
    ) {
      throw new Error(
        `Claude does not support permissionMode '${String(config.permissionMode)}'. Supported CLI modes: ${CLI_SUPPORTED_PERMISSION_MODES.join(", ")}.`,
      );
    }
    Object.assign(session.config, withoutPromptOnlySettings(config));
    session.updatedAt = new Date().toISOString();
  }

  async destroySession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) {
      if (session.abortController) {
        session.abortController.abort();
        session.abortController = null;
      }
      session.status = "terminated";
      session.files = [];
      session.updatedAt = new Date().toISOString();
      this.log("info", `Session terminated: ${sessionId}`);
    }
  }

  async listSessions(): Promise<AISession[]> {
    return Array.from(this.sessions.values()).map((s) => this.toAISession(s));
  }

  async getSessionStatus(sessionId: string): Promise<AISessionStatus> {
    return this.sessions.get(sessionId)?.status ?? "terminated";
  }

  async healthCheck(): Promise<{ ok: boolean; message?: string }> {
    const adapter = this.getAdapter();
    return adapter.healthCheck();
  }

  // ── `vibe ai run` / `vibe ai sdk` integration ────────────────────────

  getCliLaunchSpec(): {
    binary: string;
    baseArgs?: string[];
    env?: Record<string, string>;
  } | null {
    const env: Record<string, string> = {};
    const apiKey =
      process.env["ANTHROPIC_API_KEY"]?.trim() || this.cachedApiKey;
    const authToken =
      process.env["ANTHROPIC_AUTH_TOKEN"]?.trim() || this.cachedAuthToken;
    if (apiKey) env["ANTHROPIC_API_KEY"] = apiKey;
    if (authToken) env["ANTHROPIC_AUTH_TOKEN"] = authToken;
    return { binary: CLI_COMMAND, env };
  }

  async sdkOneShot(opts: {
    prompt: string;
    model?: string;
    maxTokens?: number;
    extras?: Record<string, unknown>;
  }): Promise<{ text: string; usage?: unknown }> {
    const adapter = new ClaudeSdkAdapter(() => this.resolveAuth());
    const config: AISessionConfig = {
      name: "vibe-ai-sdk",
      agentType: PROVIDER_NAME,
      model: opts.model ?? DEFAULT_MODEL,
      maxTokens: opts.maxTokens ?? DEFAULT_MAX_TOKENS,
      providerConfig: opts.extras,
    };
    const result = await adapter.sendPrompt(opts.prompt, config);
    return {
      text: result.content,
      usage: {
        inputTokens: result.inputTokens,
        outputTokens: result.outputTokens,
        model: result.model,
        durationMs: result.durationMs,
      },
    };
  }

  // ── Private Helpers ──────────────────────────────────────────────────

  private getSession(sessionId: string): ManagedSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session ${sessionId} not found`);
    if (session.status === "terminated")
      throw new Error("Session is terminated");
    return session;
  }

  /**
   * Session config plus per-prompt settings. The attachment folders always
   * come from this prompt's file contexts; a value stored on the session is
   * never used, so a session config cannot widen what the CLI may read.
   */
  private promptConfig(
    config: AISessionConfig,
    context?: AIContext[],
  ): AISessionConfig {
    return { ...config, additionalDirectories: attachmentDirectories(context) };
  }

  private buildFullPrompt(
    prompt: string,
    context?: AIContext[],
    files?: AIFileAttachment[],
  ): string {
    let fullPrompt = prompt;

    if (context && context.length > 0) {
      const contextStr = context
        .map((c) => `--- Context (${c.type}): ---\n${c.content}`)
        .join("\n\n");
      fullPrompt = `${prompt}\n\n${contextStr}`;
    }

    if (files && files.length > 0) {
      const fileStr = files
        .map((f) => {
          const textContent =
            typeof f.content === "string"
              ? f.content
              : f.content.toString("utf-8");
          return `--- File: ${f.filename} (${f.mimeType}, ${f.size} bytes) ---\n${textContent}`;
        })
        .join("\n\n");
      fullPrompt = `${fullPrompt}\n\n${fileStr}`;
    }

    return fullPrompt;
  }

  private updateSessionStats(
    session: ManagedSession,
    inputTokens: number,
    outputTokens: number,
  ): void {
    const model = session.config.model || DEFAULT_MODEL;
    const price = claudeModelPrice(model);

    session.stats.inputTokens += inputTokens;
    session.stats.outputTokens += outputTokens;
    session.stats.requestCount += 1;

    if (price) {
      const cost =
        (inputTokens / 1_000_000) * price[0] +
        (outputTokens / 1_000_000) * price[1];
      session.stats.estimatedCostUsd += cost;
    }

    if (!session.stats.modelBreakdown) {
      session.stats.modelBreakdown = {};
    }
    const breakdown = session.stats.modelBreakdown[model] ?? {
      inputTokens: 0,
      outputTokens: 0,
      requestCount: 0,
    };
    breakdown.inputTokens += inputTokens;
    breakdown.outputTokens += outputTokens;
    breakdown.requestCount += 1;
    session.stats.modelBreakdown[model] = breakdown;

    session.status = "active";
    session.updatedAt = new Date().toISOString();
  }

  private toAISession(s: ManagedSession): AISession {
    return {
      id: s.id,
      name: s.config.name,
      status: s.status,
      agentType: s.config.agentType,
      provider: PROVIDER_NAME,
      config: s.config,
      stats: s.stats,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  private log(level: "info" | "error" | "debug", msg: string): void {
    this.logger?.[level](msg);
  }
}

// ── Plugin Export ────────────────────────────────────────────────────────

function getCliVersion(): Promise<string | null> {
  return cliVersion(CLI_COMMAND);
}

const INSTALL_HINT = `bun add -g ${CLI_NPM_PACKAGE}   (or: npm install -g ${CLI_NPM_PACKAGE})`;

/**
 * Prereq routes for the Claude CLI. The checks and the install run without
 * blocking the agent's event loop (BOFF-33913): the install goes through
 * Bun first (the agent always has it), then npm, falling back to a user
 * prefix when the global npm folder is not writable.
 */
export function createPrereqsRoutes(
  install: () => InstallOutcome | Promise<InstallOutcome> = () =>
    installNpmCli(CLI_NPM_PACKAGE),
  version: () => string | null | Promise<string | null> = getCliVersion,
) {
  return new Elysia({ prefix: "/prereqs" })
    .get("/status", async () => {
      const found = await version();
      return {
        satisfied: Boolean(found),
        missing: found
          ? []
          : [
              {
                name: CLI_COMMAND,
                kind: "npm" as const,
                requiresSudo: false,
                description: `${DISPLAY_NAME} CLI for CLI mode. By hand: ${INSTALL_HINT}`,
              },
            ],
      };
    })
    .post("/install", async () => {
      if (await version())
        return prereqInstallResult(CLI_COMMAND, { ok: true, message: "" });
      const outcome = await install();
      if (outcome.ok && !(await version())) {
        return prereqInstallResult(CLI_COMMAND, {
          ok: false,
          message: `${outcome.message} finished, but the ${CLI_COMMAND} command is still not found.`,
          manual:
            "add the folder it was installed to (for Bun: ~/.bun/bin) to PATH, then restart the agent with `vibe restart`",
        });
      }
      return prereqInstallResult(CLI_COMMAND, {
        ...outcome,
        manual: outcome.manual || INSTALL_HINT,
      });
    });
}

const PLUGIN_NAME = "claude";
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();

type ClaudeVibePlugin = VibePlugin & {
  providers?: { ai?: AIAgentProvider };
};

export const createPlugin = (_ctx: ProfileContext): ClaudeVibePlugin => {
  const provider = new ClaudeProvider();

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "ai.provider.ready",
    onInit: (hostServices: HostServices) => {
      provider.setHostServices(hostServices);
      new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION, hostServices).emit(
        "ai.provider.ready",
        { provider: PLUGIN_NAME },
      );
    },
    onShutdown: async () => {
      await Promise.all(
        Array.from(provider["sessions"].keys()).map((id) =>
          provider.destroySession(id).catch(() => {}),
        ),
      );
      provider.dispose();
    },
  });

  return {
    capabilities: {
      secrets: "read",
      subprocess: true,
      gateway: false,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "Claude AI agent provider for VibeControls (dual-mode: SDK + CLI)",
    tags: ["provider", "integration"],
    apiPrefix: API_PREFIX,
    prerequisites: [
      {
        name: CLI_COMMAND,
        kind: "npm",
        requiresSudo: false,
      },
    ],
    providers: { ai: provider },
    createRoutes: () => createPrereqsRoutes(),
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
  };
};
