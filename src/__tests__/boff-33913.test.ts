/**
 * BOFF-33913: a failed Claude CLI run (for example "Not logged in · Please
 * run /login", exit 1) is an error with the next step, not the model's
 * answer, and getReadiness() feeds the provider picker.
 */
import { afterAll, describe, expect, it, mock } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

mock.module("@anthropic-ai/sdk", () => {
  class MockAnthropic {
    messages = {};
  }
  return { default: MockAnthropic };
});

const {
  claudeCliSignedIn,
  createPlugin,
  createPrereqsRoutes,
  forgetClaudeSignIn,
} = await import("../index.js");
const { hostEnv } = await import("../vendor-cli.js");

interface TestProvider {
  setMode(m: "sdk" | "cli"): void;
  createSession(c: Record<string, unknown>): Promise<{ id: string }>;
  sendPrompt(id: string, p: string): Promise<{ content: string }>;
  getReadiness(): Promise<{
    installed: boolean;
    ready: boolean;
    message: string;
    nextStep?: string;
  }>;
}

const dir = mkdtempSync(join(tmpdir(), "claude-33913-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function withFakeCli<T>(
  script: string | null,
  fn: (p: TestProvider) => Promise<T>,
): Promise<T> {
  const bin = join(dir, "claude");
  rmSync(bin, { force: true });
  if (script !== null) {
    writeFileSync(bin, `#!/bin/sh\n${script}\n`);
    chmodSync(bin, 0o755);
  }
  const saved = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
    BUN_INSTALL: process.env.BUN_INSTALL,
  };
  process.env.PATH = dir;
  process.env.HOME = dir;
  process.env.BUN_INSTALL = dir;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  try {
    const provider = createPlugin({ name: "t", dataDir: dir }).providers!
      .ai! as unknown as TestProvider;
    const internal = provider as unknown as Record<string, unknown>;
    internal["cachedApiKey"] = undefined;
    internal["cachedAuthToken"] = undefined;
    internal["hostServices"] = null;
    internal["vendorHost"] = () => ({
      ...hostEnv(),
      home: dir,
      env: process.env,
    });
    provider.setMode("cli");
    return await fn(provider);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function send(script: string): Promise<{ content: string }> {
  return withFakeCli(script, async (p) => {
    const s = await p.createSession({
      name: "t",
      agentType: "claude",
      workingDirectory: dir,
    });
    return p.sendPrompt(s.id, "hi");
  });
}

describe("Claude CLI failures", () => {
  it("returns the answer of a successful run", async () => {
    expect((await send("cat >/dev/null; echo answer")).content).toBe("answer");
  });

  it("raises a missing sign-in with the next step", async () => {
    const err = await send(
      "cat >/dev/null; echo 'Not logged in · Please run /login'; exit 1",
    ).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("exited with code 1");
    expect((err as Error).message).toContain("Not logged in");
    expect((err as Error).message).toContain(
      "Next step: Sign the Claude CLI in",
    );
  });

  it("raises a billing limit with its own step", async () => {
    await expect(
      send("cat >/dev/null; echo 'Credit balance is too low' >&2; exit 1"),
    ).rejects.toThrow("usage or billing limit");
  });
});

describe("getReadiness", () => {
  it("is ready with an installed CLI", async () => {
    const r = await withFakeCli('echo "2.1.0 (Claude Code)"', (p) =>
      p.getReadiness(),
    );
    expect(r).toMatchObject({ installed: true, ready: true });
  });

  it("is not ready when `claude auth status` says it is not signed in", async () => {
    forgetClaudeSignIn();
    const r = await withFakeCli(
      'if [ "$1" = auth ]; then echo \'{"loggedIn": false, "authMethod": "none"}\'; exit 1; fi; echo "2.1.358 (Claude Code)"',
      (p) => p.getReadiness(),
    );
    expect(r).toMatchObject({ installed: true, ready: false });
    expect(r.message).toBe(
      "Claude CLI 2.1.358 (Claude Code) is installed but not signed in.",
    );
    expect(r.nextStep).toContain("use /login");
  });

  it("is ready when the CLI is signed in", async () => {
    forgetClaudeSignIn();
    const r = await withFakeCli(
      'if [ "$1" = auth ]; then echo \'{"loggedIn": true}\'; exit 0; fi; echo "2.1.358 (Claude Code)"',
      (p) => p.getReadiness(),
    );
    expect(r).toMatchObject({ installed: true, ready: true });
  });

  it("names the install and sign-in steps when nothing is set up", async () => {
    const r = await withFakeCli(null, (p) => p.getReadiness());
    expect(r).toMatchObject({ installed: false, ready: false });
    expect(r.nextStep).toContain("vibe ai install claude");
  });

  it("is ready through the API with a key and no CLI", async () => {
    const r = await withFakeCli(null, async (p) => {
      process.env.ANTHROPIC_API_KEY = "k";
      return p.getReadiness();
    });
    expect(r.ready).toBe(true);
    expect(r.message).toContain("API key");
  });
});

describe("Claude CLI prereq routes", () => {
  async function post(app: ReturnType<typeof createPrereqsRoutes>) {
    const res = await app.handle(
      new Request("http://localhost/prereqs/install", { method: "POST" }),
    );
    return (await res.json()) as {
      ok: boolean;
      errors: Array<{ message: string }>;
    };
  }

  it("reports status, installs, and explains a CLI still not on PATH", async () => {
    let installed = false;
    const app = createPrereqsRoutes(
      () => {
        installed = true;
        return { ok: true, message: "bun add -g x", manual: "" };
      },
      () => (installed ? "2.1.358 (Claude Code)" : null),
    );
    const status = (await (
      await app.handle(new Request("http://localhost/prereqs/status"))
    ).json()) as { satisfied: boolean; missing: unknown[] };
    expect(status.satisfied).toBe(false);
    expect(status.missing).toHaveLength(1);
    expect((await post(app)).ok).toBe(true);
    expect((await post(app)).ok).toBe(true);

    const lost = createPrereqsRoutes(
      async () => ({ ok: true, message: "bun add -g x", manual: "" }),
      async () => null,
    );
    const lostBody = await post(lost);
    expect(lostBody.ok).toBe(false);
    expect(lostBody.errors[0]?.message).toContain("still not found");

    const failing = createPrereqsRoutes(
      () => ({ ok: false, message: "Neither bun nor npm", manual: "" }),
      () => null,
    );
    const failBody = await post(failing);
    expect(failBody.errors[0]?.message).toContain("Neither bun nor npm");
    expect(failBody.errors[0]?.message).toContain(
      "npm install -g @anthropic-ai/claude-code",
    );
  });
});

describe("claudeCliSignedIn", () => {
  function host(stdout: string, env: Record<string, string> = {}) {
    const calls: string[][] = [];
    return {
      calls,
      host: {
        ...hostEnv(),
        env,
        run: (cmd: string[]) => {
          calls.push(cmd);
          return { exitCode: 0, stdout, stderr: "" };
        },
      },
    };
  }

  it("reads loggedIn and remembers only a confirmed sign-in", async () => {
    forgetClaudeSignIn();
    const out = host('{"loggedIn": false}');
    expect(await claudeCliSignedIn("/b/claude", out.host)).toBe(false);
    expect(await claudeCliSignedIn("/b/claude", out.host)).toBe(false);
    expect(out.calls).toHaveLength(2);
    const inn = host('warning\n{"loggedIn": true}');
    expect(await claudeCliSignedIn("/b/claude", inn.host)).toBe(true);
    expect(await claudeCliSignedIn("/b/claude", inn.host)).toBe(true);
    expect(inn.calls).toHaveLength(1);
    forgetClaudeSignIn();
  });

  it("answers null when the CLI cannot tell", async () => {
    expect(
      await claudeCliSignedIn("/b/c", host("2.1.0 (Claude Code)").host),
    ).toBeNull();
    expect(await claudeCliSignedIn("/b/c", host("{not json").host)).toBeNull();
    expect(
      await claudeCliSignedIn("/b/c", host('{"other": 1}').host),
    ).toBeNull();
  });

  it("counts an OAuth token or a cloud provider as signed in", async () => {
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK"]) {
      const h = host('{"loggedIn": false}', { [k]: "1" });
      expect(await claudeCliSignedIn("/b/c", h.host)).toBe(true);
      expect(h.calls).toHaveLength(0);
    }
  });
});
