import type {
  AdvisorModelSelection,
  AdvisorProfile,
  AdvisorVerdict,
  OutboundProxyServerSettings,
  ProviderStartOptions,
  ThreadId,
} from "@synara/contracts";
import { Effect, ServiceMap } from "effect";

export interface AdvisorEvaluationInput {
  /** Thread being watched; carried for logging only. */
  readonly mainThreadId: ThreadId;
  readonly modelSelection: AdvisorModelSelection;
  readonly cwd?: string | undefined;
  /** Strictly resolved launch options belonging to modelSelection.instanceId. */
  readonly providerOptions?: ProviderStartOptions | undefined;
  /** Synara's network proxy setting, applied to the advisor process. */
  readonly proxy?: OutboundProxyServerSettings | undefined;
  /** User-configured review focus; cannot grant tools or override the verdict protocol. */
  readonly instructions?: string;
  /** Opt-in to isolated Git evidence or host-controlled project inspection. */
  readonly context?: AdvisorProfile["context"];
  readonly delta: string;
  /**
   * What the user asked for, rendered from the thread's recent messages.
   *
   * Separate from the delta because it has to survive every evaluation: the
   * delta is emptied each time, and the goal is what the delta is judged
   * against. Null on a thread with no user message yet.
   */
  readonly request?: string | null;
  readonly workInProgress: boolean;
}

export interface AdvisorSessionShape {
  /**
   * Ask the advisor about one delta.
   *
   * A bounded review session with its own evidence. No provider conversation
   * or tool authority survives the evaluation.
   *
   * Never fails. The advisor is an observer: a broken advisor must degrade to
   * silence, never to a stalled or failed main turn. Every failure mode -
   * unparseable output, timeout, a runtime that will not start - surfaces as
   * `null`.
   */
  readonly evaluate: (input: AdvisorEvaluationInput) => Effect.Effect<AdvisorVerdict | null>;
}

export class AdvisorSession extends ServiceMap.Service<AdvisorSession, AdvisorSessionShape>()(
  "synara/advisor/Services/AdvisorSession",
) {}
