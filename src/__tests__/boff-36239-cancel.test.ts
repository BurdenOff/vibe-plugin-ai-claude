/**
 * BOFF-36239 review: Stop in the app (cancelRequest), a deleted session and a
 * stopped plugin end the running Claude request. The CLI process is stopped
 * and the API request is aborted, instead of running on for nobody.
 */
import { afterAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { createPlugin } = await import("../index.js");

interface TestProvider {
  setMode(m: "sdk" | "cli"): void;
  createSession(c: Record<string, unknown>): Promise<{ id: string }>;
  sendPrompt(id: string, p: string): Promise<{ content: string }>;
  streamPrompt(
    id: string,
    p: string,
    context?: unknown[],
    onChunk?: (c: { type: string; content: string }) => void,
  ): Promise<{ content: string }>;
  cancelRequest(id: string): Promise<void>;
  destroySession(id: string): Promise<void>;
  getUsageStats(id: string): Promise<{ requestCount: number }>;
}

const dir = mkdtempSync(join(tmpdir(), "claude-36239-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(20);
  }
}

function newProvider(): TestProvider {
  return createPlugin({ name: "t", dataDir: dir }).providers!
    .ai! as unknown as TestProvider;
}

describe("Stop ends the Claude CLI (BOFF-36239 review)", () => {
  const pidFile = join(dir, "cli.pid");

  async function withSlowCli<T>(fn: (p: TestProvider) => Promise<T>) {
    const bin = join(dir, "claude");
    writeFileSync(bin, `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 30\n`);
    chmodSync(bin, 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${dir}:${savedPath}`;
    try {
      const p = newProvider();
      p.setMode("cli");
      return await fn(p);
    } finally {
      process.env.PATH = savedPath;
    }
  }

  async function runningPid(): Promise<number> {
    await waitFor(() => existsSync(pidFile));
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    rmSync(pidFile, { force: true });
    return pid;
  }

  it("cancelRequest stops the process and is not counted", async () => {
    await withSlowCli(async (p) => {
      const s = await p.createSession({
        name: "t",
        agentType: "claude",
        workingDirectory: dir,
      });
      const reply = p.sendPrompt(s.id, "hi");
      const pid = await runningPid();
      expect(alive(pid)).toBe(true);
      await p.cancelRequest(s.id);
      await expect(reply).rejects.toThrow("Request cancelled");
      await waitFor(() => !alive(pid));
      expect((await p.getUsageStats(s.id)).requestCount).toBe(0);
    });
  });

  it("a stopped stream ends its process and sends no done", async () => {
    await withSlowCli(async (p) => {
      const s = await p.createSession({
        name: "t",
        agentType: "claude",
        workingDirectory: dir,
      });
      const chunks: string[] = [];
      const reply = p.streamPrompt(s.id, "hi", undefined, (c) =>
        chunks.push(c.type),
      );
      const pid = await runningPid();
      await p.cancelRequest(s.id);
      await expect(reply).rejects.toThrow("Request cancelled");
      await waitFor(() => !alive(pid));
      expect(chunks).not.toContain("done");
    });
  });

  it("deleting the session stops its process", async () => {
    await withSlowCli(async (p) => {
      const s = await p.createSession({
        name: "t",
        agentType: "claude",
        workingDirectory: dir,
      });
      const reply = p.sendPrompt(s.id, "hi");
      const pid = await runningPid();
      await p.destroySession(s.id);
      await expect(reply).rejects.toThrow("Request cancelled");
      await waitFor(() => !alive(pid));
    });
  });
});

describe("Stop aborts the Claude API request (BOFF-36239 review)", () => {
  /** A fake SDK client whose requests wait until their signal aborts. */
  function fakeClient(seen: Array<AbortSignal | undefined>) {
    const pending = (signal?: AbortSignal) =>
      new Promise<never>((_, reject) => {
        seen.push(signal);
        signal?.addEventListener("abort", () =>
          reject(new Error("Request was aborted.")),
        );
      });
    return {
      messages: {
        create: (_p: unknown, o?: { signal?: AbortSignal }) =>
          pending(o?.signal),
        stream: (_p: unknown, o?: { signal?: AbortSignal }) => ({
          on() {
            return this;
          },
          finalMessage: () => pending(o?.signal),
        }),
      },
    };
  }

  function sdkProvider(seen: Array<AbortSignal | undefined>): TestProvider {
    const p = newProvider();
    p.setMode("sdk");
    const internal = p as unknown as {
      getAdapter(): Record<string, unknown>;
    };
    internal.getAdapter()["client"] = fakeClient(seen);
    return p;
  }

  it("cancelRequest aborts a one-shot request", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const p = sdkProvider(seen);
    const s = await p.createSession({ name: "t", agentType: "claude" });
    const reply = p.sendPrompt(s.id, "hi");
    await waitFor(() => seen.length === 1);
    expect(seen[0]?.aborted).toBe(false);
    await p.cancelRequest(s.id);
    await expect(reply).rejects.toThrow("Request cancelled");
    expect(seen[0]?.aborted).toBe(true);
    expect((await p.getUsageStats(s.id)).requestCount).toBe(0);
  });

  it("cancelRequest aborts a stream", async () => {
    const seen: Array<AbortSignal | undefined> = [];
    const p = sdkProvider(seen);
    const s = await p.createSession({ name: "t", agentType: "claude" });
    const reply = p.streamPrompt(s.id, "hi", undefined, () => {});
    await waitFor(() => seen.length === 1);
    await p.cancelRequest(s.id);
    await expect(reply).rejects.toThrow("Request cancelled");
    expect(seen[0]?.aborted).toBe(true);
  });
});
