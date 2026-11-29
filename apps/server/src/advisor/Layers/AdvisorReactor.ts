import { isDeepStrictEqual } from "node:util";
import {
  CommandId,
  EventId,
  MessageId,
  resolveAdvisorEnabled,
  type AdvisorDeliveryChannel,
  type AdvisorProfile,
  type AdvisorSeverity,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
  type ThreadId,
  type TurnId,
} from "@synara/contracts";
import { advisorDeliveryId, isAdvisorDeliveredMessageId } from "@synara/shared/advisorDelivery";
import { makeDrainableWorker, startDrainableWorkerProducers } from "@synara/shared/DrainableWorker";
import { resolveServerAdvisorProfiles } from "@synara/shared/serverSettings";
import {
  providerStartOptionsFromInstance,
  resolveModelSelectionInstanceId,
  resolveProviderInstance,
} from "@synara/shared/providerInstances";
import { Deferred, Effect, Layer, Option, Stream } from "effect";

import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { INITIAL_ADVISOR_IMMUNITY_STATE } from "../advisorDelivery.ts";
import {
  ADVISOR_ACTIVITY_KIND,
  ADVISOR_OBSERVATION_KIND,
  ADVISOR_OWN_ACTIVITY_KINDS,
} from "../advisorEventDigest.ts";
import {
  INITIAL_ADVISOR_PIPELINE_STATE,
  ingestAdvisorActivity,
  ingestAdvisorMessage,
  resolveAdvisorAction,
  type AdvisorEvaluationRequest,
  type AdvisorPipelineState,
} from "../advisorPipeline.ts";
import { beginAdvisorUpdate } from "../advisorEmissionGuard.ts";
import { AdvisorSession } from "../Services/AdvisorSession.ts";
import { AdvisorReactor, type AdvisorReactorShape } from "../Services/AdvisorReactor.ts";

const ADVISOR_REVIEW_CAPACITY = 64;
const ADVISOR_REVIEW_CONCURRENCY = 4;

export function formatAdvisorDelivery(input: {
  readonly severity: AdvisorSeverity;
  readonly message: string;
}): string {
  return `[advisor · ${input.severity}] ${input.message}`;
}

interface WatchedThread {
  readonly buffers: Record<AdvisorProfile["trigger"], AdvisorPipelineState>;
  readonly decisions: Map<
    string,
    { readonly sequence: number; readonly state: AdvisorPipelineState }
  >;
  readonly stop: Deferred.Deferred<void>;
  immunity: AdvisorPipelineState["immunity"];
  delivering: boolean;
  interimTurnId?: TurnId;
}

interface Review {
  readonly owner: WatchedThread;
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly provider: "codex" | "claudeAgent";
  readonly request: AdvisorEvaluationRequest;
  readonly profile: AdvisorProfile;
  readonly marker: string;
  readonly sequence: number;
}

function hasProfile(profiles: readonly AdvisorProfile[], candidate: AdvisorProfile): boolean {
  return profiles.some((profile) => profile.enabled && isDeepStrictEqual(profile, candidate));
}

function canDeliver(thread: OrchestrationThreadShell, review: Review): boolean {
  return (
    thread.latestTurn?.turnId === review.turnId &&
    (thread.session?.providerName ?? thread.modelSelection.provider) === review.provider &&
    thread.interactionMode !== "plan" &&
    thread.snoozedUntil == null &&
    !thread.hasPendingApprovals &&
    !thread.hasPendingUserInput &&
    thread.claudeCacheReview == null &&
    thread.usageLimitRecoveryCancelledTurnId !== review.turnId
  );
}

export const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const settingsService = yield* ServerSettingsService;
  const advisorSession = yield* AdvisorSession;
  const providers = yield* ProviderService;
  const watched = new Map<ThreadId, WatchedThread>();
  const stopped = new Set<ThreadId>();
  const active = new Map<Review, { signal: Deferred.Deferred<void>; inheritsDefault: boolean }>();

  const readThread = (threadId: ThreadId) =>
    snapshots.getThreadShellById(threadId).pipe(Effect.map(Option.getOrUndefined));

  const matchesThread = (review: Review, thread: OrchestrationThreadShell | undefined) =>
    thread !== undefined &&
    watched.get(review.threadId) === review.owner &&
    thread.archivedAt == null &&
    (thread.session?.providerName ?? thread.modelSelection.provider) === review.provider;

  const resolveReview = (review: Review) =>
    Effect.gen(function* () {
      const thread = yield* readThread(review.threadId);
      const settings = yield* settingsService.getSettings;
      if (
        !thread ||
        !matchesThread(review, thread) ||
        !resolveAdvisorEnabled({
          globalEnabled: settings.advisor.enabled,
          threadOverride: thread.advisorEnabled,
        }) ||
        !hasProfile(resolveServerAdvisorProfiles(settings), review.profile)
      )
        return undefined;
      return { thread, settings };
    });

  const append = (
    review: Review,
    part: string,
    kind: string,
    summary: string,
    payload: Record<string, string>,
    tone: "info" | "error" = "info",
  ) =>
    Effect.suspend(() => {
      const createdAt = new Date().toISOString();
      return engine
        .dispatch({
          type: "thread.activity.append",
          commandId: CommandId.makeUnsafe(advisorDeliveryId(review.marker, `${part}-command`)),
          threadId: review.threadId,
          activity: {
            id: EventId.makeUnsafe(advisorDeliveryId(review.marker, part)),
            kind,
            summary,
            tone,
            payload: {
              ...payload,
              advisorId: review.profile.id,
              advisorName: review.profile.name,
            },
            turnId: review.turnId,
            createdAt,
          },
          createdAt,
        })
        .pipe(Effect.asVoid);
    });

  const runStatus = (
    review: Review,
    status: "running" | "failed" | "cancelled" | "skipped",
    label: string,
  ) =>
    append(
      review,
      status,
      "advisor.run",
      `${review.profile.name}: ${label}`,
      { status },
      status === "failed" ? "error" : "info",
    );

  const continueThread = (
    review: Review,
    thread: OrchestrationThreadShell,
    text: string,
    expectedGeneration: string,
  ) =>
    Effect.gen(function* () {
      // Do not let one automatic continuation start a second one.
      const detail = yield* snapshots.getThreadDetailWithoutActivitiesById(review.threadId);
      if (Option.isNone(detail)) return false;
      const origin = detail.value.messages.findLast((message) => message.role === "user");
      if (origin && origin.dispatchOrigin != null && origin.dispatchOrigin !== "user") return false;
      if (origin && isAdvisorDeliveredMessageId(origin.id)) return false;
      const runtime = yield* (
        providers.getRuntimeSessionStopTarget?.({ threadId: review.threadId }) ??
          Effect.succeed(undefined)
      );
      if (
        runtime?.lifecycleGeneration !== expectedGeneration ||
        runtime.session?.status !== "ready"
      )
        return false;
      if (watched.get(review.threadId) !== review.owner) return false;
      return yield* engine
        .dispatch({
          type: "thread.turn.start",
          commandId: CommandId.makeUnsafe(advisorDeliveryId(review.marker, "turn")),
          threadId: review.threadId,
          message: {
            messageId: MessageId.makeUnsafe(advisorDeliveryId(review.marker, "message")),
            role: "user",
            text,
            attachments: [],
          },
          dispatchOrigin: "agent",
          dispatchMode: "queue",
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          gatewayCompletionPrecondition: {
            sourceTurnId: review.turnId,
            provider: thread.modelSelection.provider,
            ...(thread.modelSelection.instanceId
              ? { instanceId: thread.modelSelection.instanceId }
              : {}),
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            latestUserMessageAt: thread.latestUserMessageAt ?? null,
          },
          createdAt: new Date().toISOString(),
        })
        .pipe(
          Effect.as(true),
          Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.succeed(false)),
        );
    });

  const runReview = (review: Review) =>
    Effect.gen(function* () {
      const admitted = yield* resolveReview(review);
      if (!admitted) return;
      const { profile, owner, request } = review;
      const instance = resolveProviderInstance(admitted.settings, {
        provider: profile.modelSelection.provider,
        instanceId: resolveModelSelectionInstanceId(profile.modelSelection),
      });
      if (!instance?.enabled) {
        yield* runStatus(review, "failed", "Advisor account is unavailable");
        return;
      }
      const runtime = yield* (
        providers.getRuntimeSessionStopTarget?.({ threadId: review.threadId }) ??
          Effect.succeed(undefined)
      );
      const expectedGeneration = runtime?.lifecycleGeneration;
      const mainUserMessageAt = admitted.thread.latestUserMessageAt;
      const project =
        profile.context === "activity"
          ? undefined
          : Option.getOrUndefined(yield* snapshots.getProjectShellById(admitted.thread.projectId));
      const cwd =
        profile.context === "workspace" &&
        (!project || project.kind === "chat" || project.kind === "group")
          ? undefined
          : (admitted.thread.workingDirectory ??
            admitted.thread.worktreePath ??
            (admitted.thread.envMode === "worktree" ? undefined : project?.workspaceRoot));
      const signal = yield* Deferred.make<void>();
      const currentSettings = yield* settingsService.getSettings;
      if (
        !hasProfile(resolveServerAdvisorProfiles(currentSettings), profile) ||
        !resolveAdvisorEnabled({
          globalEnabled: currentSettings.advisor.enabled,
          threadOverride: admitted.thread.advisorEnabled,
        })
      )
        return;
      if (watched.get(review.threadId) !== owner) return;
      active.set(review, { signal, inheritsDefault: admitted.thread.advisorEnabled == null });
      const evaluate = Effect.raceFirst(
        advisorSession.evaluate({
          mainThreadId: review.threadId,
          modelSelection: { ...profile.modelSelection, instanceId: instance.instanceId },
          cwd: cwd ?? undefined,
          providerOptions: providerStartOptionsFromInstance(instance),
          proxy: currentSettings.network.proxy,
          instructions: profile.instructions,
          context: profile.context,
          ...request,
        }),
        Effect.raceFirst(Deferred.await(owner.stop), Deferred.await(signal)).pipe(
          Effect.as("cancelled" as const),
        ),
      );
      const outcome = yield* runStatus(review, "running", "Reviewing").pipe(
        Effect.andThen(evaluate),
        Effect.ensuring(
          Effect.sync(() => {
            active.delete(review);
          }),
        ),
      );
      const settled = outcome === "cancelled" ? undefined : yield* resolveReview(review);
      if (!settled || outcome === "cancelled") {
        const current = yield* readThread(review.threadId);
        if (current && current.archivedAt == null)
          yield* runStatus(review, "cancelled", "Review cancelled");
        return;
      }
      if (outcome === null) {
        yield* runStatus(review, "failed", "Review failed");
        return;
      }
      const current = settled.thread;
      if (!matchesThread(review, current)) return;
      const previous = owner.decisions.get(profile.id);
      const superseded = previous !== undefined && previous.sequence >= review.sequence;
      const live =
        expectedGeneration &&
        request.workInProgress &&
        runtime?.session?.activeTurnId === review.turnId &&
        current.session?.activeTurnId === review.turnId;
      const mayDeliver =
        canDeliver(current, review) &&
        !superseded &&
        current.latestUserMessageAt === mainUserMessageAt;
      const state = previous?.state ?? INITIAL_ADVISOR_PIPELINE_STATE;
      const resolved = resolveAdvisorAction({
        state: {
          ...state,
          completedTurns: owner.buffers.turn.completedTurns,
          immunity: owner.immunity,
          emission: beginAdvisorUpdate(state.emission),
        },
        verdict: outcome,
        sourceText: request.delta,
        workInProgress: request.workInProgress,
        turnRunning: Boolean(live),
        turnInterrupting: !mayDeliver || owner.delivering || profile.delivery === "suggest",
        planModeActive: current.interactionMode === "plan",
      });
      if (!superseded)
        owner.decisions.set(profile.id, { sequence: review.sequence, state: resolved.state });
      if (!resolved.action) {
        const reason = resolved.quarantined
          ? "quarantined"
          : outcome.verdict === "silent"
            ? "silent"
            : "withheld";
        yield* append(
          review,
          "observation",
          ADVISOR_OBSERVATION_KIND,
          `${profile.name}: Reviewed`,
          { reason },
        );
        return;
      }
      const { severity, message } = resolved.action;
      let channel: AdvisorDeliveryChannel = resolved.action.channel;
      const text = formatAdvisorDelivery({ severity, message });
      if (channel === "steer") {
        owner.delivering = true;
        const deliver =
          live && expectedGeneration
            ? providers
                .steerTurn(
                  {
                    threadId: review.threadId,
                    input: text,
                    interactionMode: current.interactionMode,
                  },
                  {
                    expectedTurnId: review.turnId,
                    expectedLifecycleGeneration: expectedGeneration,
                    canSteer: () => watched.get(review.threadId) === owner,
                  },
                )
                .pipe(Effect.as(true))
            : !request.workInProgress &&
                profile.delivery === "continue" &&
                current.latestTurn?.state === "completed" &&
                severity === "blocker" &&
                expectedGeneration
              ? continueThread(review, current, text, expectedGeneration)
              : Effect.succeed(false);
        const delivered = yield* deliver.pipe(
          Effect.catch(() => Effect.succeed(false)),
          Effect.ensuring(
            Effect.sync(() => {
              owner.delivering = false;
            }),
          ),
        );
        if (delivered) owner.immunity = resolved.state.immunity;
        else channel = "preserve";
      }
      yield* append(
        review,
        "advice",
        ADVISOR_ACTIVITY_KIND,
        message,
        { severity, channel },
        severity === "blocker" ? "error" : "info",
      );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Advisor review could not be recorded", { errorTag: error._tag }),
      ),
    );

  const reviews = yield* makeDrainableWorker(runReview, {
    capacity: ADVISOR_REVIEW_CAPACITY,
    concurrency: ADVISOR_REVIEW_CONCURRENCY,
  });

  const invalidate = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const existing = watched.get(threadId);
      if (!existing) return;
      watched.delete(threadId);
      yield* Deferred.succeed(existing.stop, undefined);
    });

  const processEvent = (event: OrchestrationEvent) =>
    Effect.gen(function* () {
      switch (event.type) {
        case "thread.deleted":
        case "thread.archived":
          stopped.delete(event.payload.threadId);
          yield* invalidate(event.payload.threadId);
          return;
        case "thread.turn-interrupt-requested":
        case "thread.session-stop-requested":
          stopped.add(event.payload.threadId);
          yield* invalidate(event.payload.threadId);
          return;
        case "thread.meta-updated":
          if (event.payload.advisorEnabled === false) yield* invalidate(event.payload.threadId);
          return;
        case "thread.turn-start-requested":
          if (event.payload.dispatchOrigin !== "agent") stopped.delete(event.payload.threadId);
          return;
        case "thread.message-sent":
        case "thread.activity-appended":
          break;
        default:
          return;
      }
      const { threadId } = event.payload;
      if (
        event.type === "thread.activity-appended" &&
        ADVISOR_OWN_ACTIVITY_KINDS.has(event.payload.activity.kind)
      )
        return;
      if (
        event.type === "thread.message-sent" &&
        event.payload.role === "user" &&
        event.payload.dispatchOrigin !== "agent"
      )
        stopped.delete(threadId);
      if (stopped.has(threadId)) return;
      let owner = watched.get(threadId);
      if (!owner) {
        owner = {
          buffers: { turn: INITIAL_ADVISOR_PIPELINE_STATE, live: INITIAL_ADVISOR_PIPELINE_STATE },
          decisions: new Map(),
          stop: yield* Deferred.make<void>(),
          immunity: INITIAL_ADVISOR_IMMUNITY_STATE,
          delivering: false,
        };
        watched.set(threadId, owner);
      }
      if (event.type === "thread.message-sent" && event.payload.role === "user") {
        const { messageId, role, text, dispatchOrigin } = event.payload;
        for (const trigger of ["turn", "live"] as const)
          owner.buffers[trigger] = ingestAdvisorMessage({
            state: owner.buffers[trigger],
            message: { messageId, role, text, dispatchOrigin },
          });
        return;
      }
      const activity =
        event.type === "thread.activity-appended"
          ? event.payload.activity
          : !event.payload.streaming && event.payload.role === "assistant"
            ? {
                kind: "assistant.response",
                summary: event.payload.text,
                payload: null,
                turnId: event.payload.turnId,
              }
            : undefined;
      if (!activity) return;
      const inputs = (["turn", "live"] as const).map((trigger) => {
        const ingested = ingestAdvisorActivity({
          state: owner.buffers[trigger],
          activity,
          triggerInterim: trigger === "live",
        });
        owner.buffers[trigger] = ingested.state;
        return [trigger, ingested.evaluation] as const;
      });
      if (!inputs.some(([, request]) => request !== null)) return;
      const thread = yield* readThread(threadId);
      if (!thread || thread.archivedAt != null || thread.parentThreadId != null) return;
      const provider = thread.session?.providerName ?? thread.modelSelection.provider;
      if (provider !== "codex" && provider !== "claudeAgent") return;
      const turnId = activity.turnId ?? thread.latestTurn?.turnId;
      if (!turnId) return;
      if (activity.kind !== "turn.completed" && owner.interimTurnId === turnId) return;
      const settings = yield* settingsService.getSettings;
      if (
        !resolveAdvisorEnabled({
          globalEnabled: settings.advisor.enabled,
          threadOverride: thread.advisorEnabled,
        })
      )
        return;
      for (const profile of resolveServerAdvisorProfiles(settings)) {
        const trigger = activity.kind === "turn.completed" ? "turn" : profile.trigger;
        const request = inputs.find(([candidate]) => candidate === trigger)?.[1];
        if (!request || !profile.enabled) continue;
        if (request.workInProgress) owner.interimTurnId = turnId;
        const review = {
          owner,
          threadId,
          turnId,
          provider,
          request,
          profile,
          sequence: event.sequence,
          marker: `${event.eventId}:${profile.id}`,
        } satisfies Review;
        yield* reviews
          .tryEnqueue(review)
          .pipe(
            Effect.catchTag("DrainableWorkerAdmissionError", (error) =>
              error.reason === "overloaded"
                ? runStatus(review, "skipped", "Review skipped: Advisor queue is full")
                : Effect.void,
            ),
          );
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Advisor could not process a thread event", { errorTag: error._tag }),
      ),
    );

  const events = yield* makeDrainableWorker(processEvent);
  const start: AdvisorReactorShape["start"] = () =>
    startDrainableWorkerProducers(
      events,
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          reviews.quiesce.pipe(
            Effect.andThen(Effect.forEach(watched.keys(), invalidate, { discard: true })),
          ),
        );
        yield* Effect.forkScoped(Stream.runForEach(engine.streamDomainEvents, events.enqueue));
        yield* Effect.forkScoped(
          Stream.runForEach(settingsService.streamChanges, (settings) =>
            Effect.gen(function* () {
              const profiles = resolveServerAdvisorProfiles(settings);
              for (const [review, { signal, inheritsDefault }] of active) {
                if (
                  (!settings.advisor.enabled && inheritsDefault) ||
                  !hasProfile(profiles, review.profile)
                ) {
                  yield* Deferred.succeed(signal, undefined);
                }
              }
            }),
          ),
        );
      }),
    );

  return {
    start,
    drain: events.drain.pipe(Effect.andThen(reviews.drain)),
  } satisfies AdvisorReactorShape;
});

export const AdvisorReactorLive = Layer.effect(AdvisorReactor, make);
