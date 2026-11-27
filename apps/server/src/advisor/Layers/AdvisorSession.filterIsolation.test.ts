import { stat, utimes } from "node:fs/promises";
import { join, resolve } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@synara/contracts";
import { Effect, FileSystem, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { ServerConfig } from "../../config.ts";
import { GitCoreLive } from "../../git/Layers/GitCore.ts";
import { GitCore } from "../../git/Services/GitCore.ts";
import { AdvisorInference, type AdvisorInferenceInput } from "../Services/AdvisorInference.ts";
import { make } from "./AdvisorSession.ts";

const testLayer = Layer.merge(
  NodeServices.layer,
  GitCoreLive.pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "synara-advisor-filter-config-",
      }),
    ),
    Layer.provide(NodeServices.layer),
  ),
);

describe("AdvisorSession filter isolation", () => {
  it.each(["clean", "process"] as const)(
    "collects split-index staged and unstaged evidence without executing a repository %s filter",
    async (filter) => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const git = yield* GitCore;
          const temporary = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "synara-advisor-filter-test-",
          });
          const cwd = join(temporary, "repo");
          const emptyConfig = join(temporary, "empty-config");
          const marker = join(temporary, "filter-executed");
          const script = join(temporary, "filter.cjs");
          yield* fileSystem.makeDirectory(cwd);
          yield* fileSystem.writeFileString(emptyConfig, "");
          yield* fileSystem.writeFileString(
            script,
            'const fs = require("node:fs"); fs.writeFileSync(process.argv[2], "executed"); if (process.argv[3] === "clean") process.stdin.pipe(process.stdout); else process.exit(1);',
          );
          const setupEnv: NodeJS.ProcessEnv = {
            HOME: temporary,
            XDG_CONFIG_HOME: temporary,
            GIT_CONFIG_GLOBAL: emptyConfig,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_COUNT: "0",
            GIT_CONFIG_PARAMETERS: "",
            GIT_DIR: undefined,
            GIT_COMMON_DIR: undefined,
            GIT_WORK_TREE: undefined,
            GIT_INDEX_FILE: undefined,
            GIT_OBJECT_DIRECTORY: undefined,
            GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
          };
          const setup = (args: readonly string[]) =>
            git.execute({
              operation: "AdvisorSession.filterIsolation.setup",
              cwd,
              args: ["-c", "core.fsmonitor=false", ...args],
              env: setupEnv,
              timeoutMs: 5_000,
            });
          yield* setup(["init", "--template="]);
          yield* setup(["config", "core.filemode", "false"]);
          yield* setup(["config", "core.autocrlf", "true"]);
          const project = join(cwd, "project[one]");
          yield* fileSystem.makeDirectory(project);
          yield* fileSystem.writeFileString(
            join(cwd, ".gitattributes"),
            "**/tracked.txt filter=synara-advisor-test\n",
          );
          yield* fileSystem.writeFileString(join(project, "tracked.txt"), "baseline\n");
          yield* fileSystem.writeFileString(join(project, "script.sh"), "echo unchanged\r\n");
          yield* fileSystem.writeFileString(join(cwd, "sibling.txt"), "baseline\n");
          yield* setup(["add", "--all"]);
          yield* setup(["update-index", "--chmod=+x", "--", "project[one]/script.sh"]);
          yield* setup([
            "-c",
            "user.name=Advisor test",
            "-c",
            "user.email=advisor@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-m",
            "baseline",
          ]);
          yield* fileSystem.writeFileString(join(project, "tracked.txt"), "baseline\nstaged\n");
          yield* fileSystem.writeFileString(
            join(cwd, "sibling.txt"),
            "baseline\nsibling-staged-secret\n",
          );
          yield* setup(["add", "--all"]);
          yield* setup([
            "update-index",
            filter === "clean" ? "--index-version=2" : "--index-version=4",
            "--split-index",
          ]);
          yield* fileSystem.writeFileString(
            join(project, "tracked.txt"),
            "baseline\nstaged\nunstaged\n",
          );
          yield* fileSystem.writeFileString(
            join(cwd, "sibling.txt"),
            "baseline\nsibling-staged-secret\nsibling-unstaged-secret\n",
          );
          yield* setup([
            "config",
            `filter.synara-advisor-test.${filter}`,
            `"${process.execPath}" "${script}" "${marker}" ${filter}`,
          ]);
          const indexBefore = yield* fileSystem.readFile(join(cwd, ".git", "index"));
          const sharedIndex = resolve(
            cwd,
            (yield* setup(["rev-parse", "--shared-index-path"])).stdout.trim(),
          );
          const oldTime = new Date("2001-01-01T00:00:00.000Z");
          yield* Effect.promise(() => utimes(sharedIndex, oldTime, oldTime));
          const sharedIndexMtime = yield* Effect.promise(() =>
            stat(sharedIndex).then((info) => info.mtimeMs),
          );
          const calls: AdvisorInferenceInput[] = [];
          const session = yield* make.pipe(
            Effect.provideService(AdvisorInference, {
              run: (input) => {
                calls.push(input);
                return Effect.succeed('{"verdict":"silent"}');
              },
            }),
          );
          const verdict = yield* session.evaluate({
            mainThreadId: ThreadId.makeUnsafe("advisor-filter-test"),
            modelSelection: { provider: "codex", instanceId: "codex", model: "gpt-5.5" },
            cwd: project,
            delta: "changed tracked.txt",
            context: "diff",
            workInProgress: false,
          });
          expect(verdict).toEqual({ verdict: "silent" });
          expect(calls).toHaveLength(1);
          expect(calls[0]?.prompt).toContain("+staged");
          expect(calls[0]?.prompt).toContain("+unstaged");
          expect(calls[0]?.prompt).not.toContain("sibling-staged-secret");
          expect(calls[0]?.prompt).not.toContain("sibling-unstaged-secret");
          expect(calls[0]?.prompt).not.toContain("script.sh");
          expect(yield* fileSystem.exists(marker)).toBe(false);
          expect(yield* fileSystem.readFile(join(cwd, ".git", "index"))).toEqual(indexBefore);
          expect(yield* Effect.promise(() => stat(sharedIndex).then((info) => info.mtimeMs))).toBe(
            sharedIndexMtime,
          );
        }).pipe(Effect.scoped, Effect.provide(testLayer)),
      );
    },
  );
});
