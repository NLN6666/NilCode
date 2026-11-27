import { Effect, ServiceMap, type Scope } from "effect";

export interface AdvisorReactorShape {
  /** Subscribe to domain events and begin watching threads. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;

  /** Resolve after ingesting admitted events and settling their review jobs. */
  readonly drain: Effect.Effect<void>;
}

export class AdvisorReactor extends ServiceMap.Service<AdvisorReactor, AdvisorReactorShape>()(
  "synara/advisor/Services/AdvisorReactor",
) {}
