import type {
  AdvisorModelSelection,
  OutboundProxyServerSettings,
  ProviderStartOptions,
} from "@synara/contracts";
import { Effect, ServiceMap } from "effect";

export interface AdvisorInferenceInput {
  readonly modelSelection: AdvisorModelSelection;
  /** The whole prompt: the advisor's instructions plus the delta under review. */
  readonly prompt: string;
  /** Source workspace identity only; never the provider process working directory. */
  readonly cwd?: string | undefined;
  /** Strictly resolved launch options for modelSelection.instanceId, never another account. */
  readonly providerOptions?: ProviderStartOptions | undefined;
  /** Synara's network proxy setting; absent leaves the inherited environment as is. */
  readonly proxy?: OutboundProxyServerSettings | undefined;
}

export interface AdvisorInferenceShape {
  /**
   * Run one prompt against the advisor's model and return the reply.
   *
   * One isolated invocation, one prompt, one answer. Codex uses a scoped
   * app-server thread; Claude uses safe-mode print with no tools. Neither
   * process runs in the project or loads project customizations.
   *
   * Never fails. A broken advisor must degrade to silence rather than to a
   * stalled main turn, so failures surface as `null`. Caller interruption
   * remains interruption and owns process teardown.
   */
  readonly run: (input: AdvisorInferenceInput) => Effect.Effect<string | null>;
}

export class AdvisorInference extends ServiceMap.Service<AdvisorInference, AdvisorInferenceShape>()(
  "synara/advisor/Services/AdvisorInference",
) {}
