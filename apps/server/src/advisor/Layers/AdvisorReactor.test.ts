import {
  DEFAULT_ADVISOR_PROFILE,
  DEFAULT_SERVER_SETTINGS,
  ThreadId,
  TurnId,
} from "@synara/contracts";
import type {
  AdvisorProfile,
  AdvisorVerdict,
  OrchestrationCommand,
  OrchestrationEvent,
} from "@synara/contracts";
import { Deferred, Effect, Layer, Option, Queue, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { ADVISOR_ACTIVITY_KIND, ADVISOR_OBSERVATION_KIND } from "../advisorEventDigest.ts";
import { ADVISOR_INTERIM_EVALUATION_LINES } from "../advisorPipeline.ts";
import { AdvisorSession } from "../Services/AdvisorSession.ts";
import { AdvisorReactor } from "../Services/AdvisorReactor.ts";
import { AdvisorReactorLive, formatAdvisorDelivery } from "./AdvisorReactor.ts";

const THREAD_ID = ThreadId.makeUnsafe("thread-1");
const TURN_ID = TurnId.makeUnsafe("turn-1");

function activityEvent(kind: string, summary: string, threadId = THREAD_ID): OrchestrationEvent {
  return {
    type: "thread.activity-appended",
    sequence: 1,
    eventId: `${threadId}:${kind}:${summary}`,
    aggregateKind: "thread",
    aggregateId: threadId,
    occurredAt: "2026-01-01T00:00:00Z",
    commandId: null,
    payload: {
      threadId,
      activity: {
        id: "activity-1",
        tone: "info",
        kind,
        summary,
        payload: {},
        turnId: TURN_ID,
        createdAt: "2026-01-01T00:00:00Z",
      },
    },
  } as unknown as OrchestrationEvent;
}

function messageEvent(input: {
  readonly role: string;
  readonly text: string;
  readonly messageId?: string;
  readonly dispatchOrigin?: string;
}): OrchestrationEvent {
  return {
    type: "thread.message-sent",
    sequence: 1,
    eventId: "event-1",
    aggregateKind: "thread",
    aggregateId: THREAD_ID,
    occurredAt: "2026-01-01T00:00:00Z",
    commandId: null,
    payload: {
      threadId: THREAD_ID,
      messageId: input.messageId ?? "message-1",
      role: input.role,
      text: input.text,
      dispatchOrigin: input.dispatchOrigin,
      turnId: null,
      streaming: false,
      source: "native",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  } as unknown as OrchestrationEvent;
}

interface Evaluation {
  readonly delta: string;
  readonly request: string | null;
  readonly workInProgress: boolean;
  readonly threadId: ThreadId;
  readonly provider: "codex" | "claudeAgent";
}

interface Recorder {
  readonly commands: ReadonlyArray<OrchestrationCommand>;
  readonly evaluations: ReadonlyArray<Evaluation>;
  readonly steers: Array<Parameters<ProviderServiceShape["steerTurn"]>[1]>;
}

async function withReactor<A>(
  options: {
    readonly verdicts: ReadonlyArray<AdvisorVerdict | null>;
    readonly advisorEnabled?: boolean;
    readonly threadOverride?: boolean | null;
    readonly threadProvider?: "codex" | "claudeAgent" | "omp";
    readonly profiles?: readonly AdvisorProfile[];
    readonly running?: boolean;
    readonly hasPendingApprovals?: boolean;
    readonly evaluate?: (evaluation: Evaluation) => Effect.Effect<AdvisorVerdict | null>;
  },
  body: (input: {
    readonly emit: (event: OrchestrationEvent) => Effect.Effect<void>;
    readonly recorder: Recorder;
    readonly settle: Effect.Effect<void>;
  }) => Effect.Effect<A>,
): Promise<A> {
  const commands: Array<OrchestrationCommand> = [];
  const evaluations: Array<Evaluation> = [];
  const steers: Recorder["steers"] = [];
  let verdictIndex = 0;

  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationEvent>();

        const engine = {
          dispatch: (command: OrchestrationCommand) => {
            commands.push(command);
            return Effect.succeed({ sequence: commands.length });
          },
          get streamDomainEvents() {
            return Stream.fromQueue(events);
          },
        } as unknown as import("../../orchestration/Services/OrchestrationEngine.ts").OrchestrationEngineShape;

        const snapshotQuery = {
          getThreadShellById: (threadId: ThreadId) =>
            Effect.succeed(
              Option.some({
                id: threadId,
                modelSelection: {
                  provider: options.threadProvider ?? "codex",
                  model: "fixture/model",
                },
                runtimeMode: "full-access",
                interactionMode: "default",
                workingDirectory: "/repo",
                advisorEnabled: options.threadOverride ?? null,
                worktreePath: null,
                hasPendingApprovals: options.hasPendingApprovals ?? false,
                latestTurn: { turnId: TURN_ID, state: options.running ? "running" : "completed" },
                session: options.running ? { activeTurnId: TURN_ID } : null,
              }),
            ),
        } as unknown as import("../../orchestration/Services/ProjectionSnapshotQuery.ts").ProjectionSnapshotQueryShape;

        const settings = {
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            advisor: {
              enabled: options.advisorEnabled ?? true,
              modelSelection: { provider: "codex", model: "gpt-5.1-codex" },
              ...(options.profiles !== undefined ? { profiles: options.profiles } : {}),
            },
          }),
          streamChanges: Stream.empty,
        } as unknown as import("../../serverSettings.ts").ServerSettingsShape;

        const advisorSession = {
          evaluate: (input: {
            readonly mainThreadId: ThreadId;
            readonly modelSelection: { readonly provider: "codex" | "claudeAgent" };
            readonly delta: string;
            readonly request?: string | null;
            readonly workInProgress: boolean;
          }) => {
            const evaluation = {
              delta: input.delta,
              request: input.request ?? null,
              workInProgress: input.workInProgress,
              threadId: input.mainThreadId,
              provider: input.modelSelection.provider,
            };
            evaluations.push(evaluation);
            if (options.evaluate) return options.evaluate(evaluation);
            const verdict = options.verdicts[verdictIndex] ?? null;
            verdictIndex += 1;
            return Effect.succeed(verdict);
          },
        } as unknown as import("../Services/AdvisorSession.ts").AdvisorSessionShape;
        const providers: Pick<ProviderServiceShape, "getRuntimeSessionStopTarget" | "steerTurn"> = {
          getRuntimeSessionStopTarget: ({ threadId }) =>
            Effect.succeed({
              session: options.running
                ? {
                    threadId,
                    activeTurnId: TURN_ID,
                    provider: options.threadProvider ?? "codex",
                    status: "running",
                    runtimeMode: "full-access",
                    createdAt: "2026-01-01T00:00:00Z",
                    updatedAt: "2026-01-01T00:00:00Z",
                  }
                : null,
              lifecycleGeneration: "runtime-1",
            }),
          steerTurn: (input, dispatchOptions) =>
            Effect.sync(() => {
              steers.push(dispatchOptions);
              return { threadId: input.threadId, turnId: TURN_ID };
            }),
        };

        return yield* Effect.gen(function* () {
          const reactor = yield* AdvisorReactor;
          yield* reactor.start();
          // The producer fiber picks events off the queue asynchronously, so a
          // bare drain can settle before the event has even been admitted.
          const settle = Effect.gen(function* () {
            for (let attempt = 0; attempt < 40; attempt += 1) {
              yield* Effect.sleep(5);
              yield* reactor.drain;
              if ((yield* Queue.size(events)) === 0) {
                return;
              }
            }
          });
          return yield* body({
            emit: (event) => Queue.offer(events, event).pipe(Effect.asVoid),
            recorder: { commands, evaluations, steers },
            settle,
          });
        }).pipe(
          Effect.provide(
            Layer.provide(
              AdvisorReactorLive,
              Layer.mergeAll(
                Layer.succeed(OrchestrationEngineService, engine),
                Layer.succeed(ProjectionSnapshotQuery, snapshotQuery),
                Layer.succeed(ServerSettingsService, settings),
                Layer.succeed(AdvisorSession, advisorSession),
                Layer.succeed(ProviderService, providers as ProviderServiceShape),
              ),
            ),
          ),
        );
      }),
    ),
  );
}

/** Feed one content activity, then a boundary, which is what triggers an ask. */
const oneTurn = (input: {
  readonly emit: (event: OrchestrationEvent) => Effect.Effect<void>;
  readonly settle: Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    yield* input.emit(activityEvent("tool.completed", "Ran a command"));
    yield* input.emit(activityEvent("turn.completed", "Turn completed"));
    yield* input.settle;
  });

describe("formatAdvisorDelivery", () => {
  // Without attribution the agent reads advice as a user instruction - wrong
  // about who said it and wrong about how much authority it carries.
  it("marks the message as advisor output and names the severity", () => {
    const text = formatAdvisorDelivery({ severity: "concern", message: "reuse the helper" });

    expect(text).toContain("advisor");
    expect(text).toContain("concern");
    expect(text).toContain("reuse the helper");
  });
});

describe("AdvisorReactor", () => {
  it("asks the advisor once a turn settles", async () => {
    const recorder = await withReactor({ verdicts: [{ verdict: "silent" }] }, (input) =>
      oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    expect(recorder.evaluations).toHaveLength(1);
    expect(recorder.evaluations[0]?.delta).toContain("Ran a command");
    expect(recorder.evaluations[0]?.workInProgress).toBe(false);
  });

  // Silence is the advisor's designed steady state, so it must not put words in
  // front of the agent. But it must still leave a trace: without one, an advisor
  // working perfectly and an advisor that never ran are the same empty transcript.
  // See findings.md #18.
  it("sends the agent nothing when the advisor stays silent", async () => {
    const recorder = await withReactor({ verdicts: [{ verdict: "silent" }] }, (input) =>
      oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    expect(recorder.commands.filter((command) => command.type === "thread.turn.start")).toEqual([]);
  });

  it("records an observation when the advisor stays silent", async () => {
    const recorder = await withReactor({ verdicts: [{ verdict: "silent" }] }, (input) =>
      oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    const observations = recorder.commands.filter(
      (command) =>
        command.type === "thread.activity.append" &&
        command.activity.kind === ADVISOR_OBSERVATION_KIND,
    );
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ activity: { payload: { reason: "silent" } } });
  });

  // A settled turn plus a non-blocker is the aside path: the note waits for the
  // next turn rather than restarting a turn that already finished.
  it("parks a nit for the next human turn without starting a new one", async () => {
    const recorder = await withReactor(
      { verdicts: [{ verdict: "advise", severity: "nit", message: "simpler with map" }] },
      (input) => oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    expect(recorder.commands.some((command) => command.type === "thread.turn.start")).toBe(false);
    expect(
      recorder.commands.find(
        (command) =>
          command.type === "thread.activity.append" &&
          command.activity.kind === ADVISOR_ACTIVITY_KIND,
      ),
    ).toMatchObject({ activity: { payload: { channel: "aside" } } });
  });

  it("does not turn an idle blocker into an unsolicited new turn", async () => {
    const recorder = await withReactor(
      { verdicts: [{ verdict: "advise", severity: "blocker", message: "this deletes the repo" }] },
      (input) => oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    expect(recorder.commands.some((command) => command.type === "thread.turn.start")).toBe(false);
    expect(recorder.steers).toEqual([]);
  });

  it.each([
    { threadProvider: "claudeAgent", hasPendingApprovals: false, channel: "steer" },
    { threadProvider: "codex", hasPendingApprovals: false, channel: "steer" },
    { threadProvider: "codex", hasPendingApprovals: true, channel: "preserve" },
  ] as const)(
    "$threadProvider live blocker goes to $channel (pending approval: $hasPendingApprovals)",
    async ({ threadProvider, hasPendingApprovals, channel }) => {
      const recorder = await withReactor(
        {
          running: true,
          threadProvider,
          hasPendingApprovals,
          verdicts: [
            { verdict: "advise", severity: "blocker", message: "Do not delete user files" },
          ],
        },
        (input) =>
          Effect.gen(function* () {
            for (let index = 0; index < ADVISOR_INTERIM_EVALUATION_LINES; index += 1) {
              yield* input.emit(activityEvent("tool.completed", `Tool ${index}`));
            }
            yield* input.settle;
            return input.recorder;
          }),
      );
      expect(recorder.steers).toEqual(
        channel === "steer"
          ? [
              expect.objectContaining({
                expectedTurnId: TURN_ID,
                expectedLifecycleGeneration: "runtime-1",
              }),
            ]
          : [],
      );
      expect(recorder.commands).toContainEqual(
        expect.objectContaining({
          type: "thread.activity.append",
          activity: expect.objectContaining({
            kind: ADVISOR_ACTIVITY_KIND,
            turnId: TURN_ID,
            payload: expect.objectContaining({ channel }),
          }),
        }),
      );
      expect(recorder.commands.some((command) => command.type === "thread.turn.start")).toBe(false);
    },
  );

  it("keeps other reviews moving while a Codex review is waiting", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        const secondFinished = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Effect.promise(() =>
          withReactor(
            {
              verdicts: [],
              profiles: [
                { ...DEFAULT_ADVISOR_PROFILE, id: "codex", delivery: "suggest" },
                {
                  ...DEFAULT_ADVISOR_PROFILE,
                  id: "claude",
                  delivery: "suggest",
                  modelSelection: { provider: "claudeAgent", model: "claude-sonnet-5" },
                },
              ],
              evaluate: (review) =>
                review.provider === "codex"
                  ? Deferred.succeed(firstStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.as({ verdict: "silent" }),
                    )
                  : Deferred.succeed(secondFinished, undefined).pipe(
                      Effect.as({ verdict: "silent" }),
                    ),
            },
            (input) =>
              Effect.gen(function* () {
                yield* input.emit(activityEvent("tool.completed", "Read the file"));
                yield* input.emit(activityEvent("turn.completed", "Finished"));
                yield* Deferred.await(firstStarted);
                yield* Deferred.await(secondFinished);
                yield* Deferred.succeed(release, undefined);
                yield* input.settle;
                expect(
                  input.recorder.evaluations.map(({ provider }) => provider).toSorted(),
                ).toEqual(["claudeAgent", "codex"]);
              }),
          ),
        );
      }),
    );
  });

  it("cancels an active review on Stop without steering or starting a new turn", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        yield* Effect.promise(() =>
          withReactor(
            {
              verdicts: [],
              evaluate: () =>
                Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
            },
            (input) =>
              Effect.gen(function* () {
                yield* input.emit(activityEvent("tool.completed", "Read the file"));
                yield* input.emit(activityEvent("turn.completed", "Finished"));
                yield* Deferred.await(started);
                yield* input.emit({
                  ...activityEvent("turn.completed", "Finished"),
                  type: "thread.session-stop-requested",
                  payload: { threadId: THREAD_ID, createdAt: "2026-01-02T00:00:00Z" },
                } as OrchestrationEvent);
                yield* input.settle;
                expect(input.recorder.commands).toContainEqual(
                  expect.objectContaining({
                    type: "thread.activity.append",
                    activity: expect.objectContaining({
                      payload: expect.objectContaining({ status: "cancelled" }),
                    }),
                  }),
                );
                expect(
                  input.recorder.commands.some((command) => command.type === "thread.turn.start"),
                ).toBe(false);
                expect(input.recorder.steers).toEqual([]);
              }),
          ),
        );
      }),
    );
  });

  // Advice the model never received still has to be visible, or the user sees
  // the advisor do nothing and concludes it is broken.
  it("records every delivered note as an activity", async () => {
    const recorder = await withReactor(
      { verdicts: [{ verdict: "advise", severity: "nit", message: "simpler with map" }] },
      (input) => oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    expect(recorder.commands).toContainEqual(
      expect.objectContaining({
        type: "thread.activity.append",
        activity: expect.objectContaining({
          kind: ADVISOR_ACTIVITY_KIND,
          summary: "simpler with map",
        }),
      }),
    );
  });

  it("does not ask the advisor when the feature is off", async () => {
    const recorder = await withReactor(
      { verdicts: [{ verdict: "silent" }], advisorEnabled: false },
      (input) => oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    expect(recorder.evaluations).toEqual([]);
    expect(recorder.commands).toEqual([]);
  });

  it("does not run Synara Advisor for OMP-owned threads", async () => {
    const recorder = await withReactor(
      {
        verdicts: [{ verdict: "advise", severity: "nit", message: "duplicate advisor" }],
        threadProvider: "omp",
      },
      (input) => oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    expect(recorder.evaluations).toEqual([]);
    expect(recorder.commands).toEqual([]);
  });

  // A thread's own choice beats the global default in both directions, which is
  // the whole point of an override.
  it("respects a thread that opted out while the default is on", async () => {
    const recorder = await withReactor(
      { verdicts: [{ verdict: "silent" }], advisorEnabled: true, threadOverride: false },
      (input) => oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    expect(recorder.evaluations).toEqual([]);
  });

  it("respects a thread that opted in while the default is off", async () => {
    const recorder = await withReactor(
      { verdicts: [{ verdict: "silent" }], advisorEnabled: false, threadOverride: true },
      (input) => oneTurn(input).pipe(Effect.as(input.recorder)),
    );

    expect(recorder.evaluations).toHaveLength(1);
  });

  // The advice card is an activity like any other. Feeding it back would let
  // the advisor comment on its own last note, forever.
  it("ignores its own advice activity", async () => {
    const recorder = await withReactor({ verdicts: [{ verdict: "silent" }] }, (input) =>
      Effect.gen(function* () {
        yield* input.emit(activityEvent(ADVISOR_ACTIVITY_KIND, "reuse the helper"));
        yield* input.emit(activityEvent("turn.completed", "Turn completed"));
        yield* input.settle;
        return input.recorder;
      }),
    );

    expect(recorder.evaluations).toEqual([]);
  });

  // Activities carry only the agent's side of the conversation. Without the
  // request the advisor is asked to judge drift with nothing to judge against.
  it("gives the advisor what the user asked for", async () => {
    const recorder = await withReactor({ verdicts: [{ verdict: "silent" }] }, (input) =>
      Effect.gen(function* () {
        yield* input.emit(messageEvent({ role: "user", text: "add rate limiting" }));
        yield* oneTurn(input);
        return input.recorder;
      }),
    );

    expect(recorder.evaluations[0]?.request).toContain("add rate limiting");
  });

  // The advisor's own note comes back as a role "user" message. Reading it as
  // the request would let the advisor redefine the task it is checking.
  it("does not mistake its own advice for the request", async () => {
    const recorder = await withReactor({ verdicts: [{ verdict: "silent" }] }, (input) =>
      Effect.gen(function* () {
        yield* input.emit(
          messageEvent({
            role: "user",
            text: "[advisor · nit] simpler with map",
            dispatchOrigin: "agent",
          }),
        );
        yield* oneTurn(input);
        return input.recorder;
      }),
    );

    expect(recorder.evaluations[0]?.request).toBeNull();
  });

  it("does not mistake the agent's own replies for the request", async () => {
    const recorder = await withReactor({ verdicts: [{ verdict: "silent" }] }, (input) =>
      Effect.gen(function* () {
        yield* input.emit(
          messageEvent({ role: "assistant", text: "I will start with the router" }),
        );
        yield* oneTurn(input);
        return input.recorder;
      }),
    );

    expect(recorder.evaluations[0]?.request).toBeNull();
  });
});
