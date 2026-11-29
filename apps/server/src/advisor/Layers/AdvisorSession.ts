// Builds one bounded review context and parses one stateless advisor verdict.

import { Cause, Effect, FileSystem, Layer, Path } from "effect";

import { GitCore } from "../../git/Services/GitCore.ts";
import {
  ADVISOR_SYSTEM_PROMPT,
  buildAdvisorEvaluationPrompt,
  buildAdvisorWorkspacePrompt,
  formatAdvisorWorkspaceResult,
  parseAdvisorVerdict,
  parseAdvisorWorkspaceRequest,
} from "../advisorProtocol.ts";
import { createAdvisorWorkspace } from "../advisorWorkspace.ts";
import { AdvisorInference } from "../Services/AdvisorInference.ts";
import { AdvisorSession, type AdvisorSessionShape } from "../Services/AdvisorSession.ts";

export const ADVISOR_DIFF_MAX_BYTES_PER_SCOPE = 24_000;
export const ADVISOR_DIFF_TIMEOUT_MS = 10_000;
const ADVISOR_MAX_INDEX_BYTES = 64 * 1024 * 1024;
const ADVISOR_WORKSPACE_TOOL_LIMIT = 3;
const ADVISOR_WORKSPACE_TIMEOUT_MS = 90_000;

/** Read only the link extension of an already-private Git index snapshot. */
function readSharedIndexName(
  index: Uint8Array,
  objectFormat: "sha1" | "sha256",
): string | null | undefined {
  const data = Buffer.from(index.buffer, index.byteOffset, index.byteLength);
  const hashBytes = objectFormat === "sha1" ? 20 : 32;
  const end = data.byteLength - hashBytes;
  if (end < 12 || data.readUInt32BE(0) !== 0x44495243) return null;
  const version = data.readUInt32BE(4);
  if (version < 2 || version > 4) return null;
  const entries = data.readUInt32BE(8);
  let offset = 12;
  for (let entry = 0; entry < entries; entry += 1) {
    const start = offset;
    let nameStart = start + 40 + hashBytes + 2;
    if (nameStart > end) return null;
    if ((data.readUInt16BE(nameStart - 2) & 0x4000) !== 0) {
      if (version < 3 || nameStart + 2 > end) return null;
      nameStart += 2;
    }
    if (version === 4) {
      // Version 4 prefixes the suffix pathname with a variable-length count
      // of bytes removed from the preceding pathname. Only its width matters.
      let width = 0;
      for (;;) {
        if (nameStart >= end || width >= 10) return null;
        const byte = data.readUInt8(nameStart++);
        width += 1;
        if ((byte & 0x80) === 0) break;
      }
    }
    const terminator = data.indexOf(0, nameStart);
    if (terminator < 0 || terminator >= end) return null;
    offset = version === 4 ? terminator + 1 : start + Math.ceil((terminator + 1 - start) / 8) * 8;
    if (offset > end) return null;
  }
  let sharedIndex: string | undefined;
  let sawLink = false;
  while (offset < end) {
    if (offset + 8 > end) return null;
    const length = data.readUInt32BE(offset + 4);
    const payload = offset + 8;
    const next = payload + length;
    if (next > end) return null;
    if (data.readUInt32BE(offset) === 0x6c696e6b) {
      if (sawLink || length < hashBytes) return null;
      sawLink = true;
      const oid = data.subarray(payload, payload + hashBytes);
      if (oid.some((byte) => byte !== 0)) sharedIndex = `sharedindex.${oid.toString("hex")}`;
    }
    offset = next;
  }
  return sharedIndex;
}

export const make = Effect.gen(function* () {
  const inference = yield* AdvisorInference;
  const git = yield* GitCore;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const readDiff = (cwd: string) =>
    Effect.gen(function* () {
      const isolatedGitDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "synara-advisor-diff-",
      });
      yield* fileSystem.chmod(isolatedGitDir, 0o700);
      const emptyConfigPath = path.join(isolatedGitDir, "empty-config");
      yield* fileSystem.writeFileString(emptyConfigPath, "", { mode: 0o600 });
      const sourceEnv: NodeJS.ProcessEnv = {
        HOME: isolatedGitDir,
        XDG_CONFIG_HOME: isolatedGitDir,
        GIT_DIR: undefined,
        GIT_COMMON_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_OBJECT_DIRECTORY: undefined,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
        GIT_CONFIG: undefined,
        GIT_CONFIG_PARAMETERS: "",
        GIT_CONFIG_COUNT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_SYSTEM: emptyConfigPath,
        GIT_CONFIG_GLOBAL: emptyConfigPath,
        GIT_ATTR_NOSYSTEM: "1",
        GIT_ATTR_SOURCE: undefined,
        GIT_EXTERNAL_DIFF: undefined,
        GIT_DIFF_OPTS: undefined,
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
      };
      // Only metadata is read under repository config. rev-parse does not
      // populate filespecs or invoke attribute clean/process filters.
      const source = yield* git.execute({
        operation: "AdvisorSession.diffSource",
        cwd,
        args: [
          "-c",
          "core.fsmonitor=false",
          "rev-parse",
          "--path-format=absolute",
          "--show-toplevel",
          "--git-path",
          "index",
          "--git-path",
          "objects",
          "--show-object-format",
        ],
        env: sourceEnv,
        timeoutMs: ADVISOR_DIFF_TIMEOUT_MS,
        maxOutputBytes: 16_000,
      });
      const fields = source.stdout.trimEnd().split(/\r?\n/u);
      if (source.stdoutTruncated || fields.length !== 4) return null;
      const [workTree, sourceIndex, sourceObjects, objectFormat] = fields;
      if (
        workTree === undefined ||
        sourceIndex === undefined ||
        sourceObjects === undefined ||
        ![workTree, sourceIndex, sourceObjects].every((value) => path.isAbsolute(value)) ||
        (objectFormat !== "sha1" && objectFormat !== "sha256")
      ) {
        return null;
      }
      const relativeCwd = path.relative(workTree, path.resolve(cwd));
      if (
        relativeCwd === ".." ||
        relativeCwd.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeCwd)
      ) {
        return null;
      }
      const scopePathspec =
        relativeCwd === "" ? [] : [`:(top,literal)${relativeCwd.split(path.sep).join("/")}`];
      const head = yield* git.execute({
        operation: "AdvisorSession.diffHead",
        cwd,
        args: ["rev-parse", "--verify", "--quiet", "HEAD"],
        env: sourceEnv,
        allowNonZeroExit: true,
        timeoutMs: ADVISOR_DIFF_TIMEOUT_MS,
        maxOutputBytes: 256,
      });
      const headOid = head.stdout.trim();
      if (
        head.stdoutTruncated ||
        (head.code === 0
          ? !(objectFormat === "sha1" ? /^[a-f0-9]{40}$/iu : /^[a-f0-9]{64}$/iu).test(headOid)
          : head.code !== 1 || headOid !== "")
      ) {
        return null;
      }
      const normalization = yield* git.execute({
        operation: "AdvisorSession.diffNormalization",
        cwd,
        args: ["config", "--null", "--get-regexp", "^core\\.(filemode|autocrlf|eol)$"],
        env: sourceEnv,
        allowNonZeroExit: true,
        timeoutMs: ADVISOR_DIFF_TIMEOUT_MS,
        maxOutputBytes: 4_096,
      });
      if (normalization.stdoutTruncated || ![0, 1].includes(normalization.code)) return null;
      // Preserve harmless normalization scalars, never a command, path, or
      // config include from the checkout. Without these Windows CRLF and
      // non-executable working copies can look like unrelated edits.
      const coreOptions: string[] = [];
      for (const record of normalization.stdout.toLowerCase().split("\0")) {
        const [key, value, ...extra] = record.split("\n");
        if (!value || extra.length !== 0) continue;
        if (
          (key === "core.filemode" && /^(?:true|false|yes|no|on|off|1|0)$/.test(value)) ||
          (key === "core.autocrlf" && /^(?:true|false|yes|no|on|off|1|0|input)$/.test(value)) ||
          (key === "core.eol" && /^(?:lf|crlf|native)$/.test(value))
        ) {
          coreOptions.push(`${key.slice("core.".length)} = ${value}\n`);
        }
      }
      yield* fileSystem.makeDirectory(path.join(isolatedGitDir, "refs"), { mode: 0o700 });
      yield* fileSystem.makeDirectory(path.join(isolatedGitDir, "objects"), { mode: 0o700 });
      yield* fileSystem.writeFileString(
        path.join(isolatedGitDir, "config"),
        `[core]\nrepositoryformatversion = ${objectFormat === "sha256" ? 1 : 0}\nbare = false\nfsmonitor = false\nattributesfile = ${JSON.stringify(emptyConfigPath)}\n${coreOptions.join("")}${
          objectFormat === "sha256" ? "[extensions]\nobjectformat = sha256\n" : ""
        }`,
        { mode: 0o600 },
      );
      yield* fileSystem.writeFileString(
        path.join(isolatedGitDir, "HEAD"),
        headOid ? `${headOid}\n` : "ref: refs/heads/advisor\n",
        { mode: 0o600 },
      );
      const isolatedIndex = path.join(isolatedGitDir, "index");
      if (yield* fileSystem.exists(sourceIndex)) {
        yield* fileSystem.copyFile(sourceIndex, isolatedIndex);
        yield* fileSystem.chmod(isolatedIndex, 0o600);
        if (Number((yield* fileSystem.stat(isolatedIndex)).size) > ADVISOR_MAX_INDEX_BYTES)
          return null;
        const sharedIndexName = readSharedIndexName(
          yield* fileSystem.readFile(isolatedIndex),
          objectFormat,
        );
        if (sharedIndexName === null) return null;
        if (sharedIndexName !== undefined) {
          // --shared-index-path reads/freshens the source shared index. Resolve
          // only a concrete path here; the link OID came from our private copy.
          const sharedPath = yield* git.execute({
            operation: "AdvisorSession.sharedIndexSource",
            cwd,
            args: ["rev-parse", "--path-format=absolute", "--git-path", sharedIndexName],
            env: sourceEnv,
            timeoutMs: ADVISOR_DIFF_TIMEOUT_MS,
            maxOutputBytes: 8_000,
          });
          const sharedIndex = sharedPath.stdout.trimEnd();
          if (
            sharedPath.stdoutTruncated ||
            !path.isAbsolute(sharedIndex) ||
            path.basename(sharedIndex) !== sharedIndexName
          ) {
            return null;
          }
          const isolatedSharedIndex = path.join(isolatedGitDir, sharedIndexName);
          yield* fileSystem.copyFile(sharedIndex, isolatedSharedIndex);
          yield* fileSystem.chmod(isolatedSharedIndex, 0o600);
        }
      }
      const diffEnv: NodeJS.ProcessEnv = {
        ...sourceEnv,
        GIT_DIR: isolatedGitDir,
        GIT_COMMON_DIR: isolatedGitDir,
        GIT_INDEX_FILE: isolatedIndex,
        GIT_WORK_TREE: workTree,
        GIT_OBJECT_DIRECTORY: sourceObjects,
      };
      // Diff's working-tree conversion can invoke clean/process filters even
      // with --no-ext-diff and --no-textconv. A private repository/config and
      // copied index prevent those commands, without a racy filter-name probe.
      // The source index is never mutated; untracked files are not enumerated.
      const patches: string[] = [];
      for (const staged of [true, false]) {
        const result = yield* git.execute({
          operation: staged ? "AdvisorSession.stagedDiff" : "AdvisorSession.unstagedDiff",
          cwd: isolatedGitDir,
          args: [
            "-c",
            "core.fsmonitor=false",
            "diff",
            ...(staged ? ["--cached"] : []),
            "--patch",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--ignore-submodules=all",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--",
            ...scopePathspec,
          ],
          timeoutMs: ADVISOR_DIFF_TIMEOUT_MS,
          maxOutputBytes: ADVISOR_DIFF_MAX_BYTES_PER_SCOPE,
          outputMode: "truncate",
          env: diffEnv,
        });
        const patch = result.stdout.slice(0, ADVISOR_DIFF_MAX_BYTES_PER_SCOPE);
        patches.push(
          `${staged ? "Staged" : "Unstaged"} tracked changes:\n${patch || "(none)"}${
            result.stdoutTruncated ? "\n[diff truncated]" : ""
          }`,
        );
      }
      return patches.join("\n\n");
    }).pipe(
      Effect.scoped,
      // Includes queue admission, not just subprocess time. Do not bypass the
      // shared GitCore command budget for background advisor work.
      Effect.timeoutOption(ADVISOR_DIFF_TIMEOUT_MS),
      Effect.map((result) => (result._tag === "Some" ? result.value : null)),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(null),
      ),
    );

  const evaluate: AdvisorSessionShape["evaluate"] = (input) =>
    Effect.gen(function* () {
      const diff =
        input.context === "diff"
          ? input.cwd === undefined
            ? null
            : yield* readDiff(input.cwd)
          : undefined;
      if (diff === null) {
        yield* Effect.logWarning("advisor selected diff context could not be collected", {
          threadId: input.mainThreadId,
        });
        return null;
      }
      const prompt = `${ADVISOR_SYSTEM_PROMPT}\n\n---\n\n${buildAdvisorEvaluationPrompt({
        delta: input.delta,
        request: input.request ?? null,
        workInProgress: input.workInProgress,
        ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
        ...(input.context === undefined ? {} : { context: input.context }),
        ...(diff === undefined ? {} : { diff }),
      })}`;

      const ask = (text: string) =>
        inference.run({
          modelSelection: input.modelSelection,
          prompt: text,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          ...(input.providerOptions === undefined
            ? {}
            : { providerOptions: input.providerOptions }),
          ...(input.proxy === undefined ? {} : { proxy: input.proxy }),
        });
      if (input.context === "workspace") {
        if (input.cwd === undefined) return null;
        const inspect = createAdvisorWorkspace(input.cwd);
        return yield* Effect.gen(function* () {
          const results: string[] = [];
          for (let remaining = ADVISOR_WORKSPACE_TOOL_LIMIT; remaining >= 0; remaining -= 1) {
            const text = yield* ask(prompt + buildAdvisorWorkspacePrompt(results, remaining));
            if (text === null) return null;
            const verdict = parseAdvisorVerdict(text);
            if (verdict || remaining === 0) return verdict;
            const request = parseAdvisorWorkspaceRequest(text);
            if (!request) return null;
            const result = yield* Effect.promise((signal) => inspect(request, signal));
            results.push(formatAdvisorWorkspaceResult(request, result));
          }
          return null;
        }).pipe(
          Effect.timeoutOption(ADVISOR_WORKSPACE_TIMEOUT_MS),
          Effect.map((result) => (result._tag === "Some" ? result.value : null)),
        );
      }

      const text = yield* ask(prompt);
      if (text === null) return null;
      const verdict = parseAdvisorVerdict(text);
      if (verdict === null) {
        yield* Effect.logWarning("advisor reply was not a valid verdict", {
          threadId: input.mainThreadId,
          replyLength: text.length,
        });
      }
      return verdict;
    });

  return { evaluate } satisfies AdvisorSessionShape;
});

export const AdvisorSessionLive = Layer.effect(AdvisorSession, make);
