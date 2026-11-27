import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AdvisorModelSelection, ThreadId } from "@synara/contracts";
import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import {
  AdvisorInference,
  type AdvisorInferenceInput,
  type AdvisorInferenceShape,
} from "../Services/AdvisorInference.ts";
import { AdvisorSession, type AdvisorSessionShape } from "../Services/AdvisorSession.ts";
import {
  GitCore,
  type ExecuteGitInput,
  type ExecuteGitResult,
  type GitCoreShape,
} from "../../git/Services/GitCore.ts";
import { runProcess } from "../../processRunner.ts";
import { AdvisorSessionLive } from "./AdvisorSession.ts";

const MAIN_THREAD = "thread-1" as ThreadId;
const CODEX_MODEL = { provider: "codex", instanceId: "codex", model: "gpt-5.1-codex" } as const;

interface Harness {
  /** Every prompt the advisor sent, in order. */
  readonly calls: ReadonlyArray<AdvisorInferenceInput>;
  readonly gitCalls: ReadonlyArray<ExecuteGitInput>;
  readonly sourceCwd: string;
}

/** `replies` is consumed one per evaluation; `null` means the run failed. */
async function withAdvisor<A>(
  replies: ReadonlyArray<string | null>,
  body: (input: {
    readonly advisor: AdvisorSessionShape;
    readonly harness: Harness;
  }) => Effect.Effect<A>,
  executeGit: (input: ExecuteGitInput) => Effect.Effect<ExecuteGitResult> = () =>
    Effect.succeed({ code: 0, stdout: "", stderr: "" }),
): Promise<A> {
  const source = mkdtempSync(join(tmpdir(), "synara-advisor-session-test-"));
  const sourceIndex = join(source, "index");
  const sourceObjects = join(source, "objects");
  mkdirSync(sourceObjects);
  writeFileSync(sourceIndex, Buffer.from(`444952430000000200000000${"00".repeat(20)}`, "hex"));
  const calls: Array<AdvisorInferenceInput> = [];
  const gitCalls: Array<ExecuteGitInput> = [];
  let replyIndex = 0;

  const inference: AdvisorInferenceShape = {
    run: (input) => {
      calls.push(input);
      const reply = replies[replyIndex] ?? null;
      replyIndex += 1;
      return Effect.succeed(reply);
    },
  };
  const git = {
    execute: (input: ExecuteGitInput) => {
      gitCalls.push(input);
      if (input.operation === "AdvisorSession.diffSource") {
        return Effect.succeed({
          code: 0,
          stdout: `${source}\n${sourceIndex}\n${sourceObjects}\nsha1\n`,
          stderr: "",
        });
      }
      if (
        input.operation === "AdvisorSession.diffHead" ||
        input.operation === "AdvisorSession.diffNormalization"
      ) {
        return Effect.succeed({ code: 1, stdout: "", stderr: "" });
      }
      return executeGit(input);
    },
  } as unknown as GitCoreShape;

  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const advisor = yield* AdvisorSession;
        return yield* body({ advisor, harness: { calls, gitCalls, sourceCwd: source } });
      }).pipe(
        Effect.provide(
          Layer.provide(
            AdvisorSessionLive,
            Layer.mergeAll(
              Layer.succeed(AdvisorInference, inference),
              Layer.succeed(GitCore, git),
              NodeServices.layer,
            ),
          ),
        ),
      ),
    );
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
}

const evaluate = (
  advisor: AdvisorSessionShape,
  delta: string,
  modelSelection: AdvisorModelSelection = CODEX_MODEL,
) =>
  advisor.evaluate({
    mainThreadId: MAIN_THREAD,
    modelSelection,
    delta,
    workInProgress: false,
  });

describe("AdvisorSession", () => {
  it.each([
    CODEX_MODEL,
    { provider: "claudeAgent", instanceId: "claudeAgent", model: "claude-sonnet-5" },
  ] as const)(
    "gathers project evidence for a $provider reviewer before its verdict",
    async (modelSelection) => {
      const result = await withAdvisor(
        [
          '{"tool":"glob","pattern":"src/**/*.ts"}',
          '{"tool":"grep","query":"activeOwner","glob":"src/**/*.ts"}',
          '{"tool":"read","path":"src/owner.ts","startLine":2}',
          '{"verdict":"advise","severity":"concern","message":"Recheck owner state."}',
        ],
        ({ advisor, harness }) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              runProcess("git", ["init", "--quiet"], { cwd: harness.sourceCwd }),
            );
            mkdirSync(join(harness.sourceCwd, "src"));
            writeFileSync(
              join(harness.sourceCwd, "src", "owner.ts"),
              "const activeOwner = true;\nconst details = 'confirmed';\n",
            );
            const verdict = yield* advisor.evaluate({
              mainThreadId: MAIN_THREAD,
              modelSelection,
              cwd: harness.sourceCwd,
              context: "workspace",
              delta: "Reviewed ownership",
              workInProgress: false,
            });
            return { verdict, calls: harness.calls };
          }),
      );
      expect(result.verdict).toEqual({
        verdict: "advise",
        severity: "concern",
        message: "Recheck owner state.",
      });
      expect(result.calls.map((call) => call.modelSelection)).toEqual(
        Array(4).fill(modelSelection),
      );
      expect(result.calls[1]?.prompt).toContain('"paths":["src/owner.ts"]');
      expect(result.calls[2]?.prompt).toContain("const activeOwner = true;");
      expect(result.calls[3]?.prompt).toContain("const details = 'confirmed';");
      expect(result.calls[3]?.prompt).toContain("budget is exhausted");
    },
  );

  it("does not run project requests sent to an activity-only reviewer", async () => {
    const result = await withAdvisor(
      ['{"tool":"read","path":"settings.ts"}', '{"verdict":"silent"}'],
      ({ advisor, harness }) =>
        advisor
          .evaluate({
            mainThreadId: MAIN_THREAD,
            modelSelection: CODEX_MODEL,
            cwd: harness.sourceCwd,
            context: "activity",
            delta: "Reviewed settings",
            workInProgress: false,
          })
          .pipe(Effect.map((verdict) => ({ verdict, calls: harness.calls }))),
    );
    expect(result.verdict).toBeNull();
    expect(result.calls).toHaveLength(1);
  });

  it("returns the verdict the advisor replied with", async () => {
    const verdict = await withAdvisor(
      ['{"verdict":"advise","severity":"concern","message":"reuse the helper"}'],
      ({ advisor }) => evaluate(advisor, "[tool.updated] wrote a.ts"),
    );

    expect(verdict).toEqual({
      verdict: "advise",
      severity: "concern",
      message: "reuse the helper",
    });
  });

  it("parses a silent verdict", async () => {
    const verdict = await withAdvisor(['{"verdict":"silent"}'], ({ advisor }) =>
      evaluate(advisor, "x"),
    );

    expect(verdict).toEqual({ verdict: "silent" });
  });

  it("sends the delta under review", async () => {
    const calls = await withAdvisor(['{"verdict":"silent"}'], ({ advisor, harness }) =>
      evaluate(advisor, "[tool.updated] wrote a.ts").pipe(Effect.as(harness.calls)),
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain("[tool.updated] wrote a.ts");
  });

  // Statelessness is the whole point of the rewrite: there is no session to
  // prime, so the instructions have to ride along every single time.
  it("carries its instructions on every evaluation", async () => {
    const calls = await withAdvisor(
      ['{"verdict":"silent"}', '{"verdict":"silent"}'],
      ({ advisor, harness }) =>
        evaluate(advisor, "first").pipe(
          Effect.andThen(evaluate(advisor, "second")),
          Effect.as(harness.calls),
        ),
    );

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.prompt).toContain("You are an advisor");
    }
  });

  it("puts what the user asked for in the prompt", async () => {
    const calls = await withAdvisor(['{"verdict":"silent"}'], ({ advisor, harness }) =>
      advisor
        .evaluate({
          mainThreadId: MAIN_THREAD,
          modelSelection: CODEX_MODEL,
          delta: "[tool.updated] wrote a.ts",
          request: "[user]\nadd rate limiting",
          workInProgress: false,
        })
        .pipe(Effect.as(harness.calls)),
    );

    expect(calls[0]?.prompt).toContain("add rate limiting");
  });

  it("forwards the working directory and CLI paths to the runtime", async () => {
    const providerOptions = { codex: { binaryPath: "C:\\tools\\codex.exe" } };
    const calls = await withAdvisor(['{"verdict":"silent"}'], ({ advisor, harness }) =>
      advisor
        .evaluate({
          mainThreadId: MAIN_THREAD,
          modelSelection: CODEX_MODEL,
          cwd: "/repo",
          providerOptions: providerOptions as never,
          delta: "x",
          workInProgress: false,
        })
        .pipe(Effect.as(harness.calls)),
    );

    expect(calls[0]?.cwd).toBe("/repo");
    expect(calls[0]?.providerOptions).toEqual(providerOptions);
  });

  it("forwards profile instructions without collecting files for activity-only context", async () => {
    const harness = await withAdvisor(['{"verdict":"silent"}'], ({ advisor, harness }) =>
      advisor
        .evaluate({
          mainThreadId: MAIN_THREAD,
          modelSelection: CODEX_MODEL,
          cwd: "/repo",
          delta: "x",
          context: "activity",
          instructions: "Review concurrency only.",
          workInProgress: false,
        })
        .pipe(Effect.as(harness)),
    );
    expect(harness.gitCalls).toHaveLength(0);
    expect(harness.calls[0]?.prompt).toContain("Review concurrency only.");
  });

  it("collects only bounded staged and unstaged tracked diffs through GitCore", async () => {
    const harness = await withAdvisor(
      ['{"verdict":"silent"}'],
      ({ advisor, harness }) =>
        advisor
          .evaluate({
            mainThreadId: MAIN_THREAD,
            modelSelection: CODEX_MODEL,
            cwd: harness.sourceCwd,
            delta: "changed files",
            context: "diff",
            workInProgress: false,
          })
          .pipe(Effect.as(harness)),
      (input) =>
        Effect.succeed({
          code: 0,
          stdout: input.args.includes("--cached") ? "+ staged change" : "+ unstaged change",
          stderr: "",
          stdoutTruncated: !input.args.includes("--cached"),
        }),
    );
    expect(harness.gitCalls).toHaveLength(5);
    const diffCalls = harness.gitCalls.filter((call) => call.args.includes("diff"));
    expect(diffCalls).toHaveLength(2);
    for (const call of diffCalls) {
      expect(call.cwd).toBe(call.env?.GIT_DIR);
      expect(call.env?.GIT_COMMON_DIR).toBe(call.env?.GIT_DIR);
      expect(call.env?.GIT_INDEX_FILE).toBe(join(String(call.env?.GIT_DIR), "index"));
      expect(call.env?.GIT_WORK_TREE).toBe(harness.sourceCwd);
      expect(call.env?.GIT_CONFIG_COUNT).toBe("0");
      expect(call.env?.GIT_CONFIG_PARAMETERS).toBe("");
      expect(call.args).toEqual(
        expect.arrayContaining([
          "core.fsmonitor=false",
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--",
        ]),
      );
      expect(call.maxOutputBytes).toBe(24_000);
      expect(call.outputMode).toBe("truncate");
      expect(call.args).not.toContain("--no-index");
      expect(call.args.at(-1)).toBe("--");
    }
    expect(harness.calls[0]?.prompt).toContain("+ staged change");
    expect(harness.calls[0]?.prompt).toContain("+ unstaged change");
    expect(harness.calls[0]?.prompt).toContain("[diff truncated]");
  });

  it("restricts both diffs to the literal nested project path", async () => {
    const harness = await withAdvisor(['{"verdict":"silent"}'], ({ advisor, harness }) =>
      advisor
        .evaluate({
          mainThreadId: MAIN_THREAD,
          modelSelection: CODEX_MODEL,
          cwd: join(harness.sourceCwd, "projects", "literal[one]"),
          delta: "changed files",
          context: "diff",
          workInProgress: false,
        })
        .pipe(Effect.as(harness)),
    );
    const diffCalls = harness.gitCalls.filter((call) => call.args.includes("diff"));
    expect(diffCalls).toHaveLength(2);
    for (const call of diffCalls) {
      expect(call.args.slice(-2)).toEqual(["--", ":(top,literal)projects/literal[one]"]);
    }
  });

  it("does not substitute activity-only review when selected diff context is unavailable", async () => {
    const result = await withAdvisor(['{"verdict":"silent"}'], ({ advisor, harness }) =>
      advisor
        .evaluate({
          mainThreadId: MAIN_THREAD,
          modelSelection: CODEX_MODEL,
          delta: "x",
          context: "diff",
          workInProgress: false,
        })
        .pipe(Effect.map((verdict) => ({ verdict, harness }))),
    );
    expect(result.verdict).toBeNull();
    expect(result.harness.calls).toHaveLength(0);
    expect(result.harness.gitCalls).toHaveLength(0);
  });

  it("returns null without invoking the model when diff collection fails", async () => {
    const result = await withAdvisor(
      ['{"verdict":"silent"}'],
      ({ advisor, harness }) =>
        advisor
          .evaluate({
            mainThreadId: MAIN_THREAD,
            modelSelection: CODEX_MODEL,
            cwd: harness.sourceCwd,
            delta: "x",
            context: "diff",
            workInProgress: false,
          })
          .pipe(Effect.map((verdict) => ({ verdict, harness }))),
      () => Effect.die(new Error("private repository diagnostic")),
    );
    expect(result.verdict).toBeNull();
    expect(result.harness.calls).toHaveLength(0);
  });

  it("returns null when the advisor answers with prose", async () => {
    const verdict = await withAdvisor(["I think this looks fine overall."], ({ advisor }) =>
      evaluate(advisor, "x"),
    );

    expect(verdict).toBeNull();
  });

  it("returns null when the runtime could not answer", async () => {
    const verdict = await withAdvisor([null], ({ advisor }) => evaluate(advisor, "x"));

    expect(verdict).toBeNull();
  });

  // The old shadow session switched itself off for good after three failures.
  // Nothing is remembered now, so a fixed configuration recovers by itself.
  it("keeps asking after a failure", async () => {
    const verdict = await withAdvisor([null, null, null, '{"verdict":"silent"}'], ({ advisor }) =>
      evaluate(advisor, "a").pipe(
        Effect.andThen(evaluate(advisor, "b")),
        Effect.andThen(evaluate(advisor, "c")),
        Effect.andThen(evaluate(advisor, "d")),
      ),
    );

    expect(verdict).toEqual({ verdict: "silent" });
  });
});
