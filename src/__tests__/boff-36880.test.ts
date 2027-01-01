/**
 * BOFF-36880: the session's system prompt must never be an argument of the
 * Claude CLI, because every local user can read process arguments (`ps`,
 * `/proc/<pid>/cmdline`). It goes in a private file passed with
 * `--system-prompt-file`; the prompt itself already goes on stdin.
 */
import { afterAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildClaudeCliArgs, writePrivateFile } from "../index.js";

const { createPlugin } = await import("../index.js");

const MARK = "MARK-36880";
const dir = mkdtempSync(join(tmpdir(), "claude-36880-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface TestProvider {
  setMode(m: "sdk" | "cli"): void;
  createSession(c: Record<string, unknown>): Promise<{ id: string }>;
  sendPrompt(id: string, p: string): Promise<{ content: string }>;
}

const FAKE_CLAUDE = `#!/bin/sh
mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
dir="$(dirname "$0")"
printf '%s\\n' "$@" > "$dir/last-args"
for a in "$@"; do
  case "$a" in *MARK-36880*) echo "text passed as an argument" >&2; exit 9 ;; esac
done
f=""; prev=""
for a in "$@"; do [ "$prev" = "--system-prompt-file" ] && f="$a"; prev="$a"; done
if [ -n "$f" ]; then
  printf '%s\\n' "$f" > "$dir/last-file"
  mode "$f" > "$dir/last-file-mode"
  cat "$f" > "$dir/last-system"
fi
cat > "$dir/last-input"
printf 'ok'
`;

async function send(systemPrompt: string | undefined, prompt: string) {
  const bin = join(dir, "claude");
  writeFileSync(bin, FAKE_CLAUDE);
  chmodSync(bin, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${dir}:${savedPath ?? ""}`;
  try {
    const p = createPlugin({ name: "t", dataDir: dir }).providers!
      .ai! as unknown as TestProvider;
    p.setMode("cli");
    const s = await p.createSession({
      name: "t",
      agentType: "claude",
      workingDirectory: dir,
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    });
    return await p.sendPrompt(s.id, prompt);
  } finally {
    process.env.PATH = savedPath;
  }
}

describe.skipIf(process.platform === "win32")(
  "Claude CLI system prompt transport",
  () => {
    it("passes the system prompt in a private file that is removed afterwards", async () => {
      const system = `-You are "terse". Use $HOME and \`ticks\` ${MARK}\nSecond line\r\nthird`;
      const prompt = `user words ${MARK}`;
      const reply = await send(system, prompt);
      expect(reply.content).toBe("ok");
      const args = readFileSync(join(dir, "last-args"), "utf8");
      expect(args).not.toContain(MARK);
      expect(args).not.toContain("--system-prompt\n");
      expect(readFileSync(join(dir, "last-system"), "utf8")).toBe(system);
      expect(readFileSync(join(dir, "last-file-mode"), "utf8").trim()).toBe(
        "600",
      );
      expect(readFileSync(join(dir, "last-input"), "utf8")).toBe(prompt);
      const file = readFileSync(join(dir, "last-file"), "utf8").trim();
      expect(existsSync(dirname(file))).toBe(false);
    });

    it("adds no system prompt flag when the session has none", async () => {
      rmSync(join(dir, "last-file"), { force: true });
      await send(undefined, "hello");
      const args = readFileSync(join(dir, "last-args"), "utf8");
      expect(args).not.toContain("--system-prompt");
      expect(existsSync(join(dir, "last-file"))).toBe(false);
    });
  },
);

describe("buildClaudeCliArgs system prompt", () => {
  it("never puts the system prompt text in the arguments", () => {
    const config = {
      name: "n",
      agentType: "claude",
      systemPrompt: `secret ${MARK}`,
    };
    expect(buildClaudeCliArgs(config).join(" ")).not.toContain(MARK);
    const args = buildClaudeCliArgs(config, undefined, "/tmp/x/system.txt");
    expect(
      args.slice(
        args.indexOf("--system-prompt-file"),
        args.indexOf("--system-prompt-file") + 2,
      ),
    ).toEqual(["--system-prompt-file", "/tmp/x/system.txt"]);
    expect(args.at(-1)).toBe("--print");
  });

  it("writePrivateFile creates a 0600 file in a 0700 folder and removes it", () => {
    const f = writePrivateFile("vibe-test-", "a.txt", "content");
    expect(readFileSync(f.path, "utf8")).toBe("content");
    if (process.platform !== "win32") {
      expect(statSync(f.path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(f.path)).mode & 0o777).toBe(0o700);
    }
    f.cleanup();
    expect(existsSync(dirname(f.path))).toBe(false);
  });

  it("writePrivateFile refuses a name with a path in it", () => {
    expect(() => writePrivateFile("vibe-test-", "../x.txt", "c")).toThrow(
      "plain file name",
    );
    expect(() => writePrivateFile("vibe-test-", "a/b.txt", "c")).toThrow(
      "plain file name",
    );
  });
});
