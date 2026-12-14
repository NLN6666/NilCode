import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Writable } from "node:stream";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AdvisorModelSelection, OutboundProxyServerSettings } from "@synara/contracts";
import type { RuntimeSpawnOptions } from "@synara/shared/processRuntime";
import { Effect, Layer, Logger } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ServerConfig, type ServerConfigShape } from "../../config.ts";
import { AdvisorInference } from "../Services/AdvisorInference.ts";
import {
  ADVISOR_INFERENCE_TIMEOUT_MS,
  ADVISOR_MAX_OUTPUT_BYTES,
  ADVISOR_MAX_PROMPT_BYTES,
  ADVISOR_MAX_REPLY_BYTES,
  AdvisorInferenceLive,
} from "./AdvisorInference.ts";

const runtime = vi.hoisted(() => ({
  spawn: vi.fn(),
  prepareTeardown: vi.fn(),
  teardown: vi.fn(),
  dispose: vi.fn(),
  trackAuth: vi.fn(),
  snapshotAuth: vi.fn(),
  claudeEnvironment: vi.fn(),
}));

vi.mock("@synara/shared/processRuntime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@synara/shared/processRuntime")>()),
  spawnProcess: runtime.spawn,
}));
vi.mock("../../platform/supervisedProcessTeardown.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../platform/supervisedProcessTeardown.ts")>()),
  prepareProviderProcessTeardown: runtime.prepareTeardown,
  teardownChildProcessTree: runtime.teardown,
}));
vi.mock("../../codexProcessEnv.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../codexProcessEnv.ts")>()),
  prepareCodexAuthTracking: runtime.trackAuth,
  hydrateCodexProviderCredentialEnvironment: ({ env }: { env: NodeJS.ProcessEnv }) => env,
}));
vi.mock("../../git/Layers/codexTextGenerationIsolation.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../git/Layers/codexTextGenerationIsolation.ts")>()),
  assertNoExternalCodexConfigLayers: () => undefined,
  prepareCodexTextGenerationAuthSnapshot: runtime.snapshotAuth,
}));
vi.mock("../../provider/claudeEnvironment.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../provider/claudeEnvironment.ts")>()),
  buildClaudeInstanceProcessEnv: runtime.claudeEnvironment,
}));
vi.mock("../../providerProcessPriority.ts", async () => ({
  providerProcessPriorityEnabled: (await import("effect")).Effect.succeed(false),
}));

type Request = {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
};
type FakeChild = ChildProcessWithoutNullStreams & {
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly requests: Request[];
  readonly prompt: () => string;
  readonly send: (message: unknown) => void;
  readonly finish: (code: number, text: string) => void;
};

function fakeChild(onRequest?: (request: Request, child: FakeChild) => void): FakeChild {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const events = new EventEmitter();
  const requests: Request[] = [];
  let received = "";
  let pending = "";
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      received += chunk.toString("utf8");
      pending += chunk.toString("utf8");
      for (;;) {
        const newline = pending.indexOf("\n");
        if (newline === -1) break;
        const line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (!onRequest || !line) continue;
        const request = JSON.parse(line) as Request;
        requests.push(request);
        queueMicrotask(() => onRequest(request, child));
      }
      callback();
    },
  });
  const child = Object.assign(events, {
    pid: 123_456,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin,
    stdout,
    stderr,
    requests,
    prompt: () => received,
    send: (message: unknown) => stdout.write(`${JSON.stringify(message)}\n`),
    finish: (code: number, text: string) => {
      stdout.write(text);
      Object.assign(child, { exitCode: code });
      stdout.end();
      stderr.end();
      events.emit("exit", code, null);
      events.emit("close", code, null);
    },
  }) as unknown as FakeChild;
  return child;
}

let versionProbeExitCode = 0;

function versionProbeChild(): FakeChild {
  const child = Object.assign(fakeChild(() => undefined), { kill: vi.fn() });
  setImmediate(() => child.finish(versionProbeExitCode, "codex-cli 0.125.0\n"));
  return child;
}

function codexChild(
  options: {
    readonly ackTurnId?: string;
    readonly userAgent?: string;
    readonly toolCall?: boolean;
    readonly hang?: boolean;
  } = {},
): FakeChild {
  return fakeChild((request, child) => {
    const respond = (result: unknown) => child.send({ id: request.id, result });
    if (request.method === "initialize") {
      respond({ userAgent: options.userAgent ?? "codex_cli_rs/0.125.0 (test)" });
    } else if (request.method === "thread/start") {
      respond({ thread: { id: "advisor-thread" } });
    } else if (request.method === "turn/start") {
      if (options.hang) {
        respond({ turn: { id: "advisor-turn" } });
        return;
      }
      // Exercise notifications arriving before the turn/start acknowledgement.
      child.send({
        method: "turn/started",
        params: { threadId: "advisor-thread", turn: { id: "advisor-turn" } },
      });
      if (options.toolCall) {
        child.send({
          id: "untrusted-tool-request",
          method: "item/commandExecution/requestApproval",
          params: { threadId: "advisor-thread", turnId: "advisor-turn" },
        });
        return;
      }
      for (const [threadId, turnId, text] of [
        [
          "other-thread",
          "advisor-turn",
          '{"verdict":"advise","severity":"blocker","message":"stale thread"}',
        ],
        [
          "advisor-thread",
          "other-turn",
          '{"verdict":"advise","severity":"blocker","message":"stale turn"}',
        ],
        ["advisor-thread", "advisor-turn", '{"verdict":"silent"}'],
      ]) {
        child.send({
          method: "item/completed",
          params: { threadId, turnId, item: { type: "agentMessage", id: "reply", text } },
        });
      }
      child.send({
        method: "turn/completed",
        params: { threadId: "advisor-thread", turn: { id: "advisor-turn", status: "completed" } },
      });
      respond({ turn: { id: options.ackTurnId ?? "advisor-turn" } });
    }
  });
}

const CODEX_MODEL: AdvisorModelSelection = {
  provider: "codex",
  instanceId: "codex",
  model: "gpt-5.5",
};
const CLAUDE_MODEL: AdvisorModelSelection = {
  provider: "claudeAgent",
  instanceId: "claudeAgent",
  model: "claude-opus-5",
};

let sourceHome: string;
let launch: { readonly args: readonly string[]; readonly options: RuntimeSpawnOptions } | undefined;
let selectedChild: FakeChild;
let logs: string[];
let spawned: Promise<void>;
let resolveSpawned: () => void;

beforeEach(() => {
  vi.resetAllMocks();
  versionProbeExitCode = 0;
  sourceHome = mkdtempSync(join(tmpdir(), "synara-advisor-inference-test-"));
  selectedChild = codexChild();
  launch = undefined;
  logs = [];
  spawned = new Promise((resolve) => {
    resolveSpawned = resolve;
  });
  runtime.spawn.mockImplementation(
    (_binary: string, args: readonly string[], options: RuntimeSpawnOptions) => {
      if (args[0] === "--version") return versionProbeChild();
      launch = { args, options };
      resolveSpawned();
      return selectedChild;
    },
  );
  runtime.prepareTeardown.mockReturnValue({
    teardownProcessTree: vi.fn(),
    dispose: runtime.dispose,
  });
  runtime.teardown.mockImplementation(async () => {
    Object.assign(selectedChild, { exitCode: 0 });
    selectedChild.stdout.destroy();
    selectedChild.stderr.destroy();
    selectedChild.stdin.destroy();
    return { escalated: false, signalErrors: [], capturedBeforeRootExit: true };
  });
  runtime.trackAuth.mockReturnValue({
    sourceConfigSnapshot: "",
    authSource: { kind: "missing" },
  });
  runtime.snapshotAuth.mockReturnValue(undefined);
  runtime.claudeEnvironment.mockReturnValue({
    HOME: sourceHome,
    ANTHROPIC_API_KEY: "selected-account-secret",
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  selectedChild.stdin.destroy();
  selectedChild.stdout.destroy();
  selectedChild.stderr.destroy();
  rmSync(sourceHome, { recursive: true, force: true });
});

function run(
  modelSelection: AdvisorModelSelection = CODEX_MODEL,
  prompt = "private-advisor-prompt",
  providerOptions?: Parameters<
    import("../Services/AdvisorInference.ts").AdvisorInferenceShape["run"]
  >[0]["providerOptions"],
  signal?: AbortSignal,
  proxy?: OutboundProxyServerSettings,
): Promise<string | null> {
  const logger = Logger.make(({ message }) => logs.push(JSON.stringify(message)));
  return Effect.runPromise(
    Effect.gen(function* () {
      const inference = yield* AdvisorInference;
      return yield* inference.run({
        modelSelection,
        prompt,
        cwd: sourceHome,
        ...(providerOptions === undefined ? {} : { providerOptions }),
        ...(proxy === undefined ? {} : { proxy }),
      });
    }).pipe(
      Effect.provide(
        AdvisorInferenceLive.pipe(
          Layer.provide(
            Layer.succeed(ServerConfig, {
              homeDir: sourceHome,
              stateDir: sourceHome,
            } as ServerConfigShape),
          ),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    ),
    signal === undefined ? undefined : { signal },
  );
}

describe("AdvisorInference", () => {
  it("fences the Codex reply to the acknowledged thread and turn", async () => {
    expect(await run({ ...CODEX_MODEL, options: { reasoningEffort: "high" } })).toBe(
      '{"verdict":"silent"}',
    );
    expect(selectedChild.requests.map((request) => request.method)).toEqual([
      "initialize",
      "initialized",
      "thread/start",
      "turn/start",
    ]);
    const turn = selectedChild.requests.find((request) => request.method === "turn/start");
    expect(turn?.params?.approvalPolicy).toBe("never");
    expect(turn?.params?.effort).toBe("high");
    expect(turn?.params?.sandboxPolicy).toEqual({ type: "readOnly" });
    expect(runtime.teardown).toHaveBeenCalledTimes(1);
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
    expect(existsSync(dirname(String(launch?.options.cwd)))).toBe(false);
  });

  it("strips Codex customizations and ambient credentials while preserving selected routing", async () => {
    vi.stubEnv("OPENAI_API_KEY", "ambient-api-key");
    vi.stubEnv("CODEX_API_KEY", "ambient-codex-key");
    vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "ambient-aws-token");
    runtime.trackAuth.mockReturnValue({
      authSource: { kind: "missing" },
      sourceConfigSnapshot: [
        'model_provider = "selected"',
        'notify = ["untrusted-project-command"]',
        "[mcp_servers.untrusted]",
        'command = "untrusted-project-command"',
        "[model_providers.selected]",
        'base_url = "https://selected.invalid"',
        'env_key = "SELECTED_API_KEY"',
        'wire_api = "responses"',
      ].join("\n"),
    });
    let isolatedConfig = "";
    let workFiles: string[] = [];
    const spawn = runtime.spawn.getMockImplementation()!;
    runtime.spawn.mockImplementation(
      (binary: string, args: readonly string[], options: RuntimeSpawnOptions) => {
        if (args[0] === "--version") return spawn(binary, args, options);
        isolatedConfig = readFileSync(join(String(options.env?.CODEX_HOME), "config.toml"), "utf8");
        workFiles = readdirSync(String(options.cwd));
        return spawn(binary, args, options);
      },
    );
    const modelSelection = { ...CODEX_MODEL, instanceId: "codex-account" };
    const providerOptions = {
      codex: {
        binaryPath: "selected-codex",
        homePath: sourceHome,
        environment: { SELECTED_API_KEY: "selected-key" },
      },
    };
    expect(await run(modelSelection, "review", providerOptions)).toBe('{"verdict":"silent"}');
    expect(isolatedConfig).toContain("selected.invalid");
    expect(isolatedConfig).not.toContain("untrusted-project-command");
    expect(launch?.args).toEqual(
      expect.arrayContaining(["app-server", "features.shell_tool=false"]),
    );
    // Settings the CLI only honors from its config file are written there.
    expect(isolatedConfig).toMatch(/plugins\s*=\s*false/u);
    expect(isolatedConfig).toMatch(/view_image\s*=\s*false/u);
    expect(launch?.args).not.toContain("exec");
    expect(launch?.options.cwd).not.toBe(sourceHome);
    expect(workFiles).toEqual([]);
    expect(launch?.options.env?.SELECTED_API_KEY).toBe("selected-key");
    expect(launch?.options.env?.OPENAI_API_KEY).toBeUndefined();
    expect(launch?.options.env?.CODEX_API_KEY).toBeUndefined();
    expect(launch?.options.env?.AWS_BEARER_TOKEN_BEDROCK).toBeUndefined();
    expect(runtime.snapshotAuth).toHaveBeenCalledWith({ kind: "missing" }, expect.any(String), {
      minimumValidityMs: ADVISOR_INFERENCE_TIMEOUT_MS + 360_000,
    });
  });

  it("fails closed rather than using the default account for an unresolved named instance", async () => {
    expect(await run({ ...CODEX_MODEL, instanceId: "missing-account" })).toBeNull();
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it("rejects unverified Codex versions and mismatched turn acknowledgements", async () => {
    selectedChild = codexChild({ userAgent: "unknown version" });
    expect(await run()).toBeNull();
    selectedChild = codexChild({ ackTurnId: "different-turn" });
    expect(await run()).toBeNull();
  });

  it("does not start the app server when the version probe exits non-zero", async () => {
    versionProbeExitCode = 1;
    expect(await run()).toBeNull();
    expect(runtime.spawn.mock.calls.map(([, args]) => args[0])).toEqual(["--version"]);
  });

  it("never services a provider tool or approval request", async () => {
    selectedChild = codexChild({ toolCall: true });
    expect(await run()).toBeNull();
    expect(runtime.teardown).toHaveBeenCalledTimes(1);
  });

  it("applies each Synara proxy mode to the advisor process like Synara's own requests", async () => {
    vi.stubEnv("HTTPS_PROXY", "http://inherited-https:1");
    vi.stubEnv("HTTP_PROXY", "http://inherited-http:2");
    const runWith = async (
      proxy: OutboundProxyServerSettings,
      model: AdvisorModelSelection = CODEX_MODEL,
    ) => {
      if (model.provider === "codex") selectedChild = codexChild();
      else {
        selectedChild = fakeChild();
        selectedChild.stdin.on("finish", () => selectedChild.finish(0, '{"verdict":"silent"}'));
      }
      expect(await run(model, undefined, undefined, undefined, proxy)).toBe('{"verdict":"silent"}');
      return launch?.options.env ?? {};
    };

    // env: the inherited routing is kept, including distinct HTTP and HTTPS proxies.
    const inherited = await runWith({ mode: "env", url: "http://127.0.0.1:7897", noProxy: "" });
    expect(inherited.HTTPS_PROXY).toBe("http://inherited-https:1");
    expect(inherited.HTTP_PROXY).toBe("http://inherited-http:2");

    // off: direct even though proxy variables are exported.
    const direct = await runWith({ mode: "off", url: "", noProxy: "" });
    expect(direct.HTTPS_PROXY).toBeUndefined();
    expect(direct.HTTP_PROXY).toBeUndefined();

    // manual: replaces the inherited variables, for Codex and Claude alike.
    const manual = {
      mode: "manual",
      url: "http://127.0.0.1:7897",
      noProxy: "localhost, 127.0.0.1",
    } as const;
    for (const model of [CODEX_MODEL, CLAUDE_MODEL]) {
      const env = await runWith(manual, model);
      for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
        expect(env[key]).toBe("http://127.0.0.1:7897/");
      }
      expect(env.NO_PROXY).toBe("localhost,127.0.0.1");
    }

    // A malformed manual URL connects directly, as Synara's own requests do.
    const malformed = await runWith({ mode: "manual", url: "not a url", noProxy: "" });
    expect(malformed.HTTPS_PROXY).toBeUndefined();
  });

  it("logs a Codex turn error as whitelisted labels without its provider text", async () => {
    const erroringChild = (codexErrorInfo: unknown) =>
      fakeChild((request, child) => {
        if (request.method === "initialize") {
          child.send({ id: request.id, result: { userAgent: "codex_cli_rs/0.125.0 (test)" } });
        } else if (request.method === "thread/start") {
          child.send({ id: request.id, result: { thread: { id: "advisor-thread" } } });
        } else if (request.method === "turn/start") {
          child.send({
            method: "turn/started",
            params: { threadId: "advisor-thread", turn: { id: "advisor-turn" } },
          });
          child.send({
            method: "error",
            params: {
              threadId: "advisor-thread",
              turnId: "advisor-turn",
              willRetry: false,
              error: { message: "private-provider-text", codexErrorInfo },
            },
          });
          child.send({ id: request.id, result: { turn: { id: "advisor-turn" } } });
        }
      });

    selectedChild = erroringChild({ httpConnectionFailed: { httpStatusCode: 401 } });
    expect(await run()).toBeNull();
    selectedChild = erroringChild("private-unknown-variant");
    expect(await run()).toBeNull();

    const failures = logs.filter((line) => line.includes("advisor inference failed"));
    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain('"detail":"error-notification"');
    expect(failures[0]).toContain('"codexError":"httpConnectionFailed"');
    expect(failures[0]).toContain('"httpStatus":401');
    expect(failures[1]).toContain('"codexError":"unrecognized"');
    expect(logs.join("\n")).not.toMatch(/private-provider-text|private-unknown-variant/);
  });

  it("bounds the total app-server transport before accepting a reply", async () => {
    selectedChild = fakeChild((request, child) => {
      if (request.method === "initialize") {
        child.stdout.write(Buffer.alloc(ADVISOR_MAX_OUTPUT_BYTES + 1, "x"));
      }
    });
    expect(await run()).toBeNull();
    expect(runtime.teardown).toHaveBeenCalledTimes(1);
  });

  it("runs Claude print in mandatory safe mode without tools, persistence, or project settings", async () => {
    selectedChild = fakeChild();
    selectedChild.stdin.on("finish", () => selectedChild.finish(0, '{"verdict":"silent"}'));
    const selection: AdvisorModelSelection = {
      ...CLAUDE_MODEL,
      instanceId: "claude-account",
      options: { effort: "ultracode", autoCompactWindow: "1m" },
    };
    const providerOptions = {
      claudeAgent: {
        homePath: sourceHome,
        binaryPath: "selected-claude",
        environment: { ANTHROPIC_API_KEY: "selected-key" },
      },
    };
    expect(await run(selection, "stdin-only-secret", providerOptions)).toBe('{"verdict":"silent"}');
    expect(runtime.claudeEnvironment).toHaveBeenCalledWith(
      sourceHome,
      providerOptions.claudeAgent.environment,
      expect.objectContaining({ providerInstanceId: "claude-account" }),
    );
    expect(launch?.args).toEqual([
      "-p",
      "--safe-mode",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--tools",
      "",
      "--max-turns",
      "1",
      "--model",
      "claude-opus-5[1m]",
      "--effort",
      "xhigh",
    ]);
    expect(launch?.args.join(" ")).not.toContain("stdin-only-secret");
    expect(selectedChild.prompt()).toBe("stdin-only-secret");
    expect(launch?.options.cwd).not.toBe(sourceHome);
    expect(launch?.options.env?.CLAUDE_CODE_SAFE_MODE).toBe("1");
    expect(existsSync(dirname(String(launch?.options.cwd)))).toBe(false);
  });

  it("rejects oversized prompts before starting a provider", async () => {
    expect(await run(CODEX_MODEL, "x".repeat(ADVISOR_MAX_PROMPT_BYTES + 1))).toBeNull();
    expect(runtime.spawn).not.toHaveBeenCalled();
  });

  it.each(["stdout", "stderr"] as const)(
    "bounds Claude %s without logging its contents",
    async (stream) => {
      selectedChild = fakeChild();
      selectedChild.stdin.on("finish", () => {
        selectedChild[stream].write(
          Buffer.alloc(
            stream === "stdout" ? ADVISOR_MAX_REPLY_BYTES + 1 : ADVISOR_MAX_OUTPUT_BYTES + 1,
            "s",
          ),
        );
      });
      expect(await run(CLAUDE_MODEL)).toBeNull();
      expect(runtime.teardown).toHaveBeenCalledTimes(1);
      expect(logs.join("\n")).not.toContain("s".repeat(100));
    },
  );

  it("does not report a reply when process-tree cleanup fails", async () => {
    runtime.teardown.mockRejectedValue(new Error("private-advisor-prompt selected-account-secret"));
    expect(await run()).toBeNull();
    expect(logs.join("\n")).not.toContain("private-advisor-prompt");
    expect(logs.join("\n")).not.toContain("selected-account-secret");
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
  });

  it.each(["codex", "claudeAgent"] as const)(
    "propagates %s cancellation and reaps the provider before deleting its workspace",
    async (provider) => {
      selectedChild = provider === "codex" ? codexChild({ hang: true }) : fakeChild();
      let workspaceExistedDuringTeardown = false;
      const teardown = runtime.teardown.getMockImplementation()!;
      runtime.teardown.mockImplementation(async (...args: unknown[]) => {
        workspaceExistedDuringTeardown = existsSync(String(launch?.options.cwd));
        return teardown(...args);
      });
      const controller = new AbortController();
      const pending = run(
        provider === "codex" ? CODEX_MODEL : CLAUDE_MODEL,
        "review",
        undefined,
        controller.signal,
      );
      await spawned;
      controller.abort();
      await expect(pending).rejects.toBeDefined();
      expect(runtime.teardown).toHaveBeenCalledTimes(1);
      expect(workspaceExistedDuringTeardown).toBe(true);
      expect(existsSync(dirname(String(launch?.options.cwd)))).toBe(false);
    },
  );

  it.each(["codex", "claudeAgent"] as const)(
    "times out stalled %s and closes its scoped resources",
    async (provider) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      selectedChild = provider === "codex" ? codexChild({ hang: true }) : fakeChild();
      const pending = run(provider === "codex" ? CODEX_MODEL : CLAUDE_MODEL);
      await spawned;
      await vi.advanceTimersByTimeAsync(ADVISOR_INFERENCE_TIMEOUT_MS + 1);
      expect(await pending).toBeNull();
      expect(runtime.teardown).toHaveBeenCalledTimes(1);
      expect(runtime.dispose).toHaveBeenCalledTimes(1);
      expect(logs.join("\n")).toContain("advisor inference timed out");
    },
  );
});
