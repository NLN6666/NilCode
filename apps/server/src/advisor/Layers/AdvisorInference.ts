// One isolated, tool-free invocation per evaluation. Provider account routing
// comes from the reactor; project state is supplied only as bounded prompt data.

import type { ChildProcessWithoutNullStreams } from "node:child_process";

import type { AdvisorModelSelection } from "@synara/contracts";
import { getModelSelectionStringOptionValue, resolveApiModelId } from "@synara/shared/model";
import { JsonRpcStdioRequestRegistry } from "@synara/shared/jsonrpc-stdio";
import { spawnProcess } from "@synara/shared/processRuntime";
import { Cause, Effect, FileSystem, Layer, Path } from "effect";

import { CodexJsonlFramer, CodexJsonlWriter } from "../../codexAppServerTransport.ts";
import {
  hydrateCodexProviderCredentialEnvironment,
  prepareCodexAuthTracking,
} from "../../codexProcessEnv.ts";
import { ServerConfig } from "../../config.ts";
import { resolveOutboundProxy } from "../../outboundProxyRuntime.ts";
import {
  assertNoExternalCodexConfigLayers,
  buildCodexTextGenerationChildEnv,
  buildCodexTextGenerationCliConfigArgs,
  buildCodexTextGenerationConfig,
  buildCodexTextGenerationModelCatalog,
  buildCodexTextGenerationRuntimeConfig,
  prepareCodexTextGenerationAuthSnapshot,
  writePrivateFileString,
} from "../../git/Layers/codexTextGenerationIsolation.ts";
import {
  prepareProviderProcessTeardown,
  teardownChildProcessTree,
} from "../../platform/supervisedProcessTeardown.ts";
import { buildClaudeInstanceProcessEnv } from "../../provider/claudeEnvironment.ts";
import {
  isCodexCliVersionSupported,
  parseCodexCliVersion,
} from "../../provider/codexCliVersion.ts";
import { codexErrorCode, codexErrorHttpStatus } from "../../provider/usageLimit.ts";
import { withoutProviderCredentialEnvironment } from "../../providerChildEnvironment.ts";
import { providerProcessPriorityEnabled } from "../../providerProcessPriority.ts";
import {
  AdvisorInference,
  type AdvisorInferenceInput,
  type AdvisorInferenceShape,
} from "../Services/AdvisorInference.ts";

export const ADVISOR_INFERENCE_TIMEOUT_MS = 90_000;
export const ADVISOR_MAX_PROMPT_BYTES = 192 * 1024;
export const ADVISOR_MAX_REPLY_BYTES = 64 * 1024;
export const ADVISOR_MAX_OUTPUT_BYTES = 1024 * 1024;
const ADVISOR_SETUP_TIMEOUT_MS = 5_000;

type FailureReason =
  | "account"
  | "input"
  | "prepare"
  | "spawn"
  | "provider"
  | "output"
  | "cancelled";

const RPC_METHODS = ["initialize", "thread/start", "turn/start"] as const;
type RpcMethod = (typeof RPC_METHODS)[number] | "other";

// Which check rejected the run. Fixed labels only, so they are safe to log;
// "provider" alone could not tell a stalled handshake from a refused turn.
type FailureDetail =
  | `rpc-timeout:${RpcMethod}`
  | `rpc-rejected:${RpcMethod}`
  | "error-notification"
  | "turn-aborted"
  | "turn-not-completed"
  | "turn-id-mismatch"
  | "unexpected-item"
  | "server-request"
  | "malformed-message"
  | "unsupported-version"
  | "invalid-thread-start"
  | "invalid-turn-start"
  | "process-ended"
  | "nonzero-exit-or-empty";

// Codex's structured CodexErrorInfo variants. codexErrorCode returns whatever
// string the provider sent, so only these names are ever logged.
const KNOWN_CODEX_ERRORS = [
  "contextWindowExceeded",
  "usageLimitExceeded",
  "rateLimitExceeded",
  "server_overloaded",
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
  "internalServerError",
  "unauthorized",
  "badRequest",
  "sandboxError",
  "threadRollbackFailed",
  "other",
] as const;

interface CodexErrorEvidence {
  readonly codexError: (typeof KNOWN_CODEX_ERRORS)[number] | "unrecognized" | "absent";
  readonly httpStatus?: number;
}

function classifyCodexError(error: unknown): CodexErrorEvidence {
  const code = codexErrorCode(error);
  const codexError =
    code === undefined
      ? "absent"
      : (KNOWN_CODEX_ERRORS.find((known) => known === code) ?? "unrecognized");
  const httpStatus = codexErrorHttpStatus(error);
  return httpStatus === undefined ? { codexError } : { codexError, httpStatus };
}

class AdvisorInferenceError extends Error {
  constructor(
    readonly reason: FailureReason,
    readonly detail?: FailureDetail,
    readonly codexError?: CodexErrorEvidence,
  ) {
    // Never incorporate provider output, prompts, account paths, or credentials.
    super(`Advisor inference failed (${reason}).`);
  }
}

/** The failure stage, safe to log: fixed labels, never provider output. */
function failureLabels(cause: Cause.Cause<unknown>): {
  readonly reason: FailureReason | "unknown";
  readonly detail?: FailureDetail;
} & Partial<CodexErrorEvidence> {
  const error = Cause.squash(cause);
  if (!(error instanceof AdvisorInferenceError)) return { reason: "unknown" };
  return {
    reason: error.reason,
    ...(error.detail ? { detail: error.detail } : {}),
    ...error.codexError,
  };
}

function readEffort(selection: AdvisorModelSelection): string | undefined {
  const effort = getModelSelectionStringOptionValue(
    selection,
    selection.provider === "codex" ? "reasoningEffort" : "effort",
  )?.trim();
  if (!effort || !/^[a-z][a-z0-9_-]{0,31}$/iu.test(effort)) return undefined;
  if (selection.provider === "claudeAgent") {
    if (effort === "ultrathink") return undefined;
    if (effort === "ultracode") return "xhigh";
  }
  return effort;
}

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
] as const;

// Codex and Claude do their own networking, so Synara's proxy setting can only
// reach them through the standard variables. Same contract as Synara's own
// requests: "env" keeps the inherited variables, "off" connects directly even
// when they are set, and "manual" replaces them (a malformed URL means direct).
function applyProxySetting(
  env: Record<string, string | undefined>,
  setting: AdvisorInferenceInput["proxy"],
): void {
  if (setting === undefined || setting.mode === "env") return;
  for (const key of PROXY_ENV_KEYS) delete env[key];
  const proxy = resolveOutboundProxy({ network: { proxy: setting }, env: {} });
  if (!proxy) return;
  for (const key of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
    env[key] = proxy.url.href;
  }
  for (const key of ["NO_PROXY", "no_proxy"]) env[key] = proxy.noProxy.join(",");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function runClaude(
  child: ChildProcessWithoutNullStreams,
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let replyBytes = 0;
    let outputBytes = 0;
    let settled = false;
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      child.off("error", onError);
      child.off("close", onClose);
      child.stdin.off("error", onError);
      child.stdout.off("data", onStdout);
      child.stdout.off("error", onError);
      child.stderr.off("data", onStderr);
      child.stderr.off("error", onError);
    };
    const fail = (reason: FailureReason, detail?: FailureDetail) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new AdvisorInferenceError(reason, detail));
    };
    const accountOutput = (bytes: number) => {
      outputBytes += bytes;
      if (outputBytes > ADVISOR_MAX_OUTPUT_BYTES) fail("output");
    };
    const onStdout = (value: Buffer) => {
      if (settled) return;
      accountOutput(value.byteLength);
      replyBytes += value.byteLength;
      if (settled || replyBytes > ADVISOR_MAX_REPLY_BYTES) {
        fail("output");
        return;
      }
      chunks.push(value);
    };
    // Stderr is drained but never retained or included in diagnostics.
    const onStderr = (value: Buffer) => accountOutput(value.byteLength);
    const onError = () => fail("provider", "process-ended");
    const onAbort = () => fail("cancelled");
    const onClose = (code: number | null) => {
      if (settled) return;
      const reply = Buffer.concat(chunks, replyBytes).toString("utf8").trim();
      if (code !== 0 || reply.length === 0) {
        fail("provider", "nonzero-exit-or-empty");
        return;
      }
      settled = true;
      cleanup();
      resolve(reply);
    };
    child.on("error", onError);
    child.on("close", onClose);
    child.stdin.on("error", onError);
    child.stdout.on("data", onStdout);
    child.stdout.on("error", onError);
    child.stderr.on("data", onStderr);
    child.stderr.on("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else if (child.exitCode !== null || child.signalCode !== null)
      fail("provider", "process-ended");
    else child.stdin.end(prompt, "utf8");
  });
}

async function runCodex(
  child: ChildProcessWithoutNullStreams,
  input: AdvisorInferenceInput,
  cwd: string,
  signal: AbortSignal,
): Promise<string> {
  const framer = new CodexJsonlFramer(ADVISOR_MAX_OUTPUT_BYTES);
  const writer = new CodexJsonlWriter(
    child.stdin,
    ADVISOR_MAX_OUTPUT_BYTES,
    ADVISOR_MAX_OUTPUT_BYTES,
  );
  const requests = new JsonRpcStdioRequestRegistry({
    requestTimeoutMs: ADVISOR_SETUP_TIMEOUT_MS,
    timeoutError: (method) =>
      new AdvisorInferenceError(
        "provider",
        `rpc-timeout:${RPC_METHODS.find((known) => known === method) ?? "other"}`,
      ),
    responseError: ({ method }) =>
      new AdvisorInferenceError(
        "provider",
        `rpc-rejected:${RPC_METHODS.find((known) => known === method) ?? "other"}`,
      ),
  });
  let active = true;
  let failure: AdvisorInferenceError | undefined;
  let outputBytes = 0;
  let threadId: string | undefined;
  let turnId: string | undefined;
  let turnRequested = false;
  const messages = new Map<string, string>();
  let complete: (reply: string) => void = () => {};
  let rejectCompletion: (error: Error) => void = () => {};
  const completion = new Promise<string>((resolve, reject) => {
    complete = resolve;
    rejectCompletion = reject;
  });
  // A transport can fail while initialize/thread/start is still being awaited.
  void completion.catch(() => {});
  const fail = (reason: FailureReason, detail?: FailureDetail, codexError?: CodexErrorEvidence) => {
    if (!active) return;
    active = false;
    const error = new AdvisorInferenceError(reason, detail, codexError);
    failure = error;
    requests.rejectAll(error);
    writer.close(error);
    rejectCompletion(error);
  };
  const accountOutput = (bytes: number) => {
    outputBytes += bytes;
    if (outputBytes > ADVISOR_MAX_OUTPUT_BYTES) fail("output");
  };
  const onStderr = (value: Buffer) => accountOutput(value.byteLength);
  const onError = () => fail("provider", "process-ended");
  const onAbort = () => fail("cancelled");
  const onStdout = (value: Buffer) => {
    if (!active) return;
    accountOutput(value.byteLength);
    if (!active) return;
    try {
      for (const line of framer.push(value)) {
        if (!active) return;
        const message = asRecord(JSON.parse(line));
        if (!message) throw new AdvisorInferenceError("provider", "malformed-message");
        const id = message.id;
        if (typeof id === "number" || typeof id === "string") {
          if (typeof message.method === "string") {
            // There is no host tool or approval authority on this connection.
            // Deny the request and retire the whole invocation.
            void writer
              .write({ id, error: { code: -32601, message: "Advisor tools are disabled." } })
              .catch(() => {});
            fail("provider", "server-request");
            return;
          }
          requests.handleResponse({
            id,
            result: message.result,
            ...(message.error === undefined
              ? {}
              : { error: { code: -32603, message: "Advisor provider rejected the request." } }),
          });
          continue;
        }
        const params = asRecord(message.params);
        if (!params || params.threadId !== threadId || !turnRequested) continue;
        const turn = asRecord(params.turn);
        const eventTurnId = typeof params.turnId === "string" ? params.turnId : turn?.id;
        if (message.method === "turn/started" && typeof eventTurnId === "string") {
          if (turnId !== undefined && turnId !== eventTurnId) {
            fail("provider", "turn-id-mismatch");
            return;
          }
          turnId = eventTurnId;
        }
        if (turnId === undefined || eventTurnId !== turnId) continue;
        if (message.method === "item/started" || message.method === "item/completed") {
          const item = asRecord(params.item);
          if (
            !item ||
            !["agentMessage", "userMessage", "reasoning", "plan"].includes(String(item.type))
          ) {
            fail("provider", "unexpected-item");
            return;
          }
          if (
            item.type === "agentMessage" &&
            typeof item.id === "string" &&
            typeof item.text === "string"
          ) {
            if (Buffer.byteLength(item.text, "utf8") > ADVISOR_MAX_REPLY_BYTES) {
              fail("output");
              return;
            }
            messages.set(item.id, item.text);
          }
        } else if (message.method === "item/agentMessage/delta") {
          if (typeof params.itemId !== "string" || typeof params.delta !== "string") continue;
          const text = (messages.get(params.itemId) ?? "") + params.delta;
          if (Buffer.byteLength(text, "utf8") > ADVISOR_MAX_REPLY_BYTES) {
            fail("output");
            return;
          }
          messages.set(params.itemId, text);
        } else if (message.method === "turn/completed") {
          if (turn?.status !== "completed") {
            fail("provider", "turn-not-completed", classifyCodexError(turn?.error));
            return;
          }
          const reply = [...messages.values()].at(-1)?.trim();
          if (!reply) {
            fail("output");
            return;
          }
          complete(reply);
        } else if (message.method === "turn/aborted") {
          fail("provider", "turn-aborted");
          return;
        } else if (message.method === "error" && params.willRetry !== true) {
          fail("provider", "error-notification", classifyCodexError(params.error));
          return;
        }
      }
    } catch (error) {
      fail("provider", error instanceof AdvisorInferenceError ? error.detail : "malformed-message");
    }
  };
  child.on("error", onError);
  child.on("exit", onError);
  child.stdin.on("error", onError);
  child.stdout.on("data", onStdout);
  child.stdout.on("error", onError);
  child.stdout.on("end", onError);
  child.stderr.on("data", onStderr);
  child.stderr.on("error", onError);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal.aborted) throw new AdvisorInferenceError("cancelled");
    if (child.exitCode !== null || child.signalCode !== null)
      throw new AdvisorInferenceError("provider", "process-ended");
    const initialize = asRecord(
      await requests.request(
        "initialize",
        {
          clientInfo: { name: "synara_advisor", title: "Synara Advisor", version: "0.1.0" },
          capabilities: { experimentalApi: true },
        },
        (message) => writer.write(message),
      ),
    );
    const version =
      typeof initialize?.userAgent === "string" ? parseCodexCliVersion(initialize.userAgent) : null;
    if (version === null || !isCodexCliVersionSupported(version)) {
      throw new AdvisorInferenceError("provider", "unsupported-version");
    }
    await writer.write({ method: "initialized" });
    const opened = asRecord(
      await requests.request(
        "thread/start",
        {
          model: resolveApiModelId(input.modelSelection),
          cwd,
          approvalPolicy: "never",
          sandbox: "read-only",
          experimentalRawEvents: false,
        },
        (message) => writer.write(message),
      ),
    );
    const openedThread = asRecord(opened?.thread);
    if (typeof openedThread?.id !== "string")
      throw new AdvisorInferenceError("provider", "invalid-thread-start");
    threadId = openedThread.id;
    turnRequested = true;
    const effort = readEffort(input.modelSelection);
    const started = asRecord(
      await requests.request(
        "turn/start",
        {
          threadId,
          model: resolveApiModelId(input.modelSelection),
          input: [{ type: "text", text: input.prompt }],
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly" },
          summary: "none",
          ...(effort === undefined ? {} : { effort }),
        },
        (message) => writer.write(message),
      ),
    );
    const startedTurn = asRecord(started?.turn);
    if (
      typeof startedTurn?.id !== "string" ||
      (turnId !== undefined && startedTurn.id !== turnId)
    ) {
      throw new AdvisorInferenceError("provider", "invalid-turn-start");
    }
    turnId = startedTurn.id;
    const reply = await completion;
    if (failure) throw failure;
    return reply;
  } finally {
    active = false;
    const stopped = new AdvisorInferenceError("cancelled");
    requests.rejectAll(stopped);
    writer.close(stopped);
    framer.close();
    signal.removeEventListener("abort", onAbort);
    child.off("error", onError);
    child.off("exit", onError);
    child.stdin.off("error", onError);
    child.stdout.off("data", onStdout);
    child.stdout.off("error", onError);
    child.stdout.off("end", onError);
    child.stderr.off("data", onStderr);
    child.stderr.off("error", onError);
  }
}

const CODEX_VERSION_PROBE_TIMEOUT_MS = 5_000;

function probeCodexVersion(
  binaryPath: string,
  cwd: string,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawnProcess(binaryPath, ["--version"], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      ownProcessGroup: true,
    });
    let output = "";
    let settled = false;
    const finish = (error?: Error, exitCode?: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      // Like the git text-generation probe, only a clean exit vouches for the output.
      const version = error || exitCode !== 0 ? null : parseCodexCliVersion(output);
      if (version !== null && isCodexCliVersionSupported(version)) {
        resolve(version);
        return;
      }
      child.kill();
      reject(error ?? new Error("unsupported Codex CLI version"));
    };
    const onAbort = () => finish(new Error("aborted"));
    const timer = setTimeout(
      () => finish(new Error("version probe timed out")),
      CODEX_VERSION_PROBE_TIMEOUT_MS,
    );
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.on("error", (error) => finish(error));
    child.on("close", (code: number | null) => finish(undefined, code));
  });
}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig;

  const resolveInvocation = (input: AdvisorInferenceInput) =>
    Effect.gen(function* () {
      const selection = input.modelSelection;
      const options = input.providerOptions?.[selection.provider];
      const accountScoped = selection.instanceId !== selection.provider;
      if (
        accountScoped &&
        (!options ||
          (!options.homePath &&
            options.environment === undefined &&
            !(
              selection.provider === "codex" &&
              (input.providerOptions?.codex?.accountId ||
                input.providerOptions?.codex?.shadowHomePath)
            )))
      ) {
        return yield* Effect.fail(new AdvisorInferenceError("account"));
      }
      const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "synara-advisor-" });
      yield* fileSystem.chmod(homePath, 0o700);
      const cwd = path.join(homePath, "work");
      const tempPath = path.join(homePath, "tmp");
      yield* fileSystem.makeDirectory(cwd, { mode: 0o700 });
      yield* fileSystem.makeDirectory(tempPath, { mode: 0o700 });
      const effort = readEffort(selection);
      if (selection.provider === "claudeAgent") {
        const claude = input.providerOptions?.claudeAgent;
        const env = buildClaudeInstanceProcessEnv(claude?.homePath, claude?.environment, {
          homeDir: serverConfig.homeDir,
          isolationRootDir: serverConfig.stateDir,
          ...(selection.instanceId !== undefined
            ? { providerInstanceId: selection.instanceId }
            : {}),
        });
        Object.assign(env, {
          CLAUDE_CODE_SAFE_MODE: "1",
          PWD: cwd,
          TMPDIR: tempPath,
          TMP: tempPath,
          TEMP: tempPath,
        });
        applyProxySetting(env, input.proxy);
        return {
          binaryPath: claude?.binaryPath?.trim() || "claude",
          cwd,
          env,
          args: [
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
            resolveApiModelId(selection),
            ...(effort === undefined ? [] : ["--effort", effort]),
          ],
        };
      }

      yield* Effect.try({
        try: assertNoExternalCodexConfigLayers,
        catch: () => new AdvisorInferenceError("prepare"),
      });
      const codex = input.providerOptions?.codex;
      const explicitEnvironment = codex?.environment;
      const isolateAccount =
        accountScoped ||
        Boolean(codex?.accountId || codex?.homePath || codex?.shadowHomePath) ||
        explicitEnvironment !== undefined;
      const trustedEnvironment = isolateAccount
        ? withoutProviderCredentialEnvironment(process.env)
        : { ...process.env };
      if (isolateAccount) {
        for (const key of Object.keys(trustedEnvironment)) {
          if (/^(?:OPENAI_|AWS_|CODEX_API_KEY$)/iu.test(key)) delete trustedEnvironment[key];
        }
      }
      const sourceEnvironment = { ...trustedEnvironment, ...explicitEnvironment };
      const prepared = yield* Effect.try({
        try: () => {
          const tracking = prepareCodexAuthTracking({
            env: sourceEnvironment,
            ...(codex?.homePath ? { homePath: codex.homePath } : {}),
            ...(codex?.shadowHomePath ? { shadowHomePath: codex.shadowHomePath } : {}),
            ...(codex?.accountId ? { accountId: codex.accountId } : {}),
            ...(explicitEnvironment ? { explicitProviderEnvironment: explicitEnvironment } : {}),
          });
          const config = buildCodexTextGenerationConfig(tracking.sourceConfigSnapshot);
          if (isolateAccount) {
            for (const key of config.providerEnvKeys) {
              if (!Object.hasOwn(explicitEnvironment ?? {}, key)) delete sourceEnvironment[key];
            }
          }
          const hydrated = hydrateCodexProviderCredentialEnvironment({
            env: sourceEnvironment,
            credentialEnvNames: config.providerEnvKeys,
            trustedEnv: trustedEnvironment,
            ...(isolateAccount ? { readEnvironment: () => ({}) } : {}),
          });
          prepareCodexTextGenerationAuthSnapshot(tracking.authSource, homePath, {
            minimumValidityMs: ADVISOR_INFERENCE_TIMEOUT_MS + 360_000,
          });
          return { config, hydrated };
        },
        catch: () => new AdvisorInferenceError("prepare"),
      });
      const env = yield* Effect.try({
        try: () =>
          buildCodexTextGenerationChildEnv({
            sourceEnv: prepared.hydrated,
            trustedPlatformEnv: trustedEnvironment,
            isolatedHomePath: homePath,
            isolatedTempPath: tempPath,
            providerEnvKeys: prepared.config.providerEnvKeys,
            usesAwsCredentials: prepared.config.usesAwsCredentials,
            ...(prepared.config.awsRegion ? { awsRegion: prepared.config.awsRegion } : {}),
          }),
        catch: () => new AdvisorInferenceError("prepare"),
      });
      env.PWD = cwd;
      applyProxySetting(env, input.proxy);
      const binaryPath = codex?.binaryPath?.trim() || "codex";
      // Which tool settings the CLI accepts depends on its version, so probe it
      // with the same isolated environment before writing the private config.
      const codexVersion = yield* Effect.tryPromise({
        try: (signal) => probeCodexVersion(binaryPath, cwd, env, signal),
        catch: () => new AdvisorInferenceError("prepare"),
      });
      const catalogPath = path.join(homePath, "models.json");
      yield* writePrivateFileString(
        catalogPath,
        buildCodexTextGenerationModelCatalog(resolveApiModelId(selection)),
      );
      yield* writePrivateFileString(
        path.join(homePath, "config.toml"),
        buildCodexTextGenerationRuntimeConfig(prepared.config.content, catalogPath, codexVersion),
      );
      return {
        binaryPath,
        cwd,
        env,
        args: [
          "app-server",
          ...buildCodexTextGenerationCliConfigArgs(catalogPath, codexVersion),
          ...(effort === undefined
            ? []
            : ["--config", `model_reasoning_effort=${JSON.stringify(effort)}`]),
        ],
      };
    });

  const run: AdvisorInferenceShape["run"] = (input) =>
    Effect.gen(function* () {
      let cleanupFailed = false;
      const result = yield* Effect.gen(function* () {
        if (Buffer.byteLength(input.prompt, "utf8") > ADVISOR_MAX_PROMPT_BYTES) {
          return yield* Effect.fail(new AdvisorInferenceError("input"));
        }
        const invocation = yield* resolveInvocation(input).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
        const lowerPriority = yield* providerProcessPriorityEnabled;
        const teardown = yield* Effect.acquireRelease(
          Effect.sync(() => prepareProviderProcessTeardown({}, ADVISOR_SETUP_TIMEOUT_MS)),
          (prepared) => Effect.sync(prepared.dispose),
        );
        const waitUntilReady = teardown.waitUntilReady;
        if (waitUntilReady) {
          const ready = yield* Effect.tryPromise(waitUntilReady);
          if (!ready) return yield* Effect.fail(new AdvisorInferenceError("prepare"));
        }
        const child = yield* Effect.acquireRelease(
          Effect.try({
            try: () => {
              const spawned = spawnProcess(invocation.binaryPath, invocation.args, {
                cwd: invocation.cwd,
                env: invocation.env,
                stdio: ["pipe", "pipe", "pipe"],
                ownProcessGroup: true,
                lowerPriority,
              });
              // Keep a harmless listener through scoped teardown, after the
              // protocol collector has detached its own failure listener.
              spawned.on("error", () => {});
              spawned.stdin.on("error", () => {});
              spawned.stdout.on("error", () => {});
              spawned.stderr.on("error", () => {});
              return spawned;
            },
            catch: () => new AdvisorInferenceError("spawn"),
          }),
          (spawned) =>
            Effect.tryPromise(() =>
              teardownChildProcessTree(spawned, teardown.teardownProcessTree),
            ).pipe(
              Effect.catch(() => {
                cleanupFailed = true;
                return Effect.logWarning("advisor process cleanup could not prove exit", {
                  provider: input.modelSelection.provider,
                });
              }),
            ),
        );
        return yield* Effect.tryPromise({
          try: (signal) =>
            input.modelSelection.provider === "codex"
              ? runCodex(child, input, invocation.cwd, signal)
              : runClaude(child, input.prompt, signal),
          catch: (error) =>
            error instanceof AdvisorInferenceError ? error : new AdvisorInferenceError("provider"),
        });
      }).pipe(
        Effect.scoped,
        Effect.timeoutOption(ADVISOR_INFERENCE_TIMEOUT_MS),
        Effect.flatMap((response) =>
          response._tag === "Some"
            ? Effect.succeed(response.value)
            : Effect.logWarning("advisor inference timed out", {
                provider: input.modelSelection.provider,
                timeoutMs: ADVISOR_INFERENCE_TIMEOUT_MS,
              }).pipe(Effect.as(null)),
        ),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.interrupt
            : Effect.logWarning("advisor inference failed", {
                provider: input.modelSelection.provider,
                ...failureLabels(cause),
              }).pipe(Effect.as(null)),
        ),
      );
      return cleanupFailed ? null : result;
    });

  return { run } satisfies AdvisorInferenceShape;
});

export const AdvisorInferenceLive = Layer.effect(AdvisorInference, make);
