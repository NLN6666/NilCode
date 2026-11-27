import { Schema } from "effect";

import { TrimmedNonEmptyString, type AdvisorThreadOverride } from "./baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "./model";
import { ClaudeModelSelection, CodexModelSelection } from "./orchestration";

/**
 * Providers an advisor may run on.
 *
 * Deliberately narrower than `ModelSelection`: the host has isolated reviewer
 * execution and conditional same-turn delivery for Codex and Claude.
 */
export const AdvisorModelSelection = Schema.Union([CodexModelSelection, ClaudeModelSelection]);
export type AdvisorModelSelection = typeof AdvisorModelSelection.Type;

export const AdvisorProfileId = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
export const AdvisorProfile = Schema.Struct({
  id: AdvisorProfileId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  enabled: Schema.Boolean,
  modelSelection: AdvisorModelSelection,
  instructions: Schema.String.check(Schema.isMaxLength(8_000)),
  trigger: Schema.Literals(["turn", "live"]),
  delivery: Schema.Literals(["suggest", "steer", "continue"]),
  context: Schema.Literals(["activity", "diff", "workspace"]),
});
export type AdvisorProfile = typeof AdvisorProfile.Type;

export const DEFAULT_ADVISOR_PROFILE: AdvisorProfile = {
  id: "default",
  name: "Advisor",
  enabled: true,
  modelSelection: { provider: "codex", model: DEFAULT_MODEL_BY_PROVIDER.codex },
  instructions: "",
  trigger: "live",
  delivery: "steer",
  context: "activity",
};

export const AdvisorServerSettings = Schema.Struct({
  // Opt-in: advisor mode spends a second model's tokens on every turn, so an
  // install that never configures it must never start paying for it.
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  modelSelection: AdvisorModelSelection.pipe(
    Schema.withDecodingDefault(() => DEFAULT_ADVISOR_PROFILE.modelSelection),
  ),
  // Absence preserves the legacy single advisor. An explicit empty list means
  // the user deleted every advisor and must not recreate the legacy entry.
  profiles: Schema.optionalKey(Schema.Array(AdvisorProfile).check(Schema.isMaxLength(16))),
});
export type AdvisorServerSettings = typeof AdvisorServerSettings.Type;

export function resolveAdvisorProfiles(settings: AdvisorServerSettings): readonly AdvisorProfile[] {
  return (
    settings.profiles ?? [{ ...DEFAULT_ADVISOR_PROFILE, modelSelection: settings.modelSelection }]
  );
}

export const DEFAULT_ADVISOR_SETTINGS: AdvisorServerSettings = Schema.decodeSync(
  AdvisorServerSettings,
)({});

/**
 * Activity kind carrying an advisor note in the transcript.
 *
 * `OrchestrationThreadActivity.kind` is a free string, so adding one costs no
 * schema compatibility - unlike `tone`, which is a literal union. Shared here
 * because the server writes it and the web app renders it.
 */
export const ADVISOR_ACTIVITY_KIND = "advisor.advice";

/**
 * Activity kind recording that the advisor looked and chose not to speak.
 *
 * Silence is the advisor's expected answer, which means a working advisor and an
 * advisor that never ran look identical in the transcript - the failure mode that
 * made users report the feature as broken while it was behaving exactly as designed.
 * This kind is what separates the two. It carries no message: the whole content is
 * "it looked, at this time, and had nothing to raise".
 *
 * A distinct kind rather than a flag on the note payload, so that anything reading
 * for real advice (`ADVISOR_ACTIVITY_KIND`) keeps matching only real advice.
 */
export const ADVISOR_OBSERVATION_KIND = "advisor.observation";

export { AdvisorThreadOverride } from "./baseSchemas";

/** Whether the advisor watches a given thread. */
export function resolveAdvisorEnabled(input: {
  readonly globalEnabled: boolean;
  readonly threadOverride: AdvisorThreadOverride | undefined;
}): boolean {
  return input.threadOverride ?? input.globalEnabled;
}

/**
 * How much of the main model's attention a note is worth.
 *
 * Modelled on Oh My Pi's advisor (see README acknowledgements). Without a
 * severity axis the only choices are "interrupt for everything" and "interrupt
 * for nothing", and the vast majority of advice does not deserve an interrupt.
 *
 * Ordered weakest to strongest; the order is load-bearing, since a repeated note
 * is only allowed through when it escalates.
 */
export const ADVISOR_SEVERITIES = ["nit", "concern", "blocker"] as const;

export const AdvisorSeverity = Schema.Literals(ADVISOR_SEVERITIES);
export type AdvisorSeverity = typeof AdvisorSeverity.Type;

/**
 * Where an accepted note is delivered.
 *
 * An aside is carried into the next ordinary human turn, not sent by itself.
 * Steer reaches the original live turn (or an explicitly opted-in follow-up);
 * preserve only records a card.
 */
export const ADVISOR_DELIVERY_CHANNELS = ["aside", "steer", "preserve"] as const;

export const AdvisorDeliveryChannel = Schema.Literals(ADVISOR_DELIVERY_CHANNELS);
export type AdvisorDeliveryChannel = typeof AdvisorDeliveryChannel.Type;

/**
 * Why an evaluation produced no advice.
 *
 * Not equally interesting, which is the reason they are distinguished at all:
 *   - silent      -> the model had nothing to raise. The designed steady state.
 *   - withheld    -> the model did advise and a guard dropped it (deduped, or a
 *                    severity too low for a mid-turn interrupt). A rule ate real
 *                    advice, which the user may want to know about.
 *   - quarantined -> the advisor's own output was rejected as malformed.
 */
export const ADVISOR_OBSERVATION_REASONS = ["silent", "withheld", "quarantined"] as const;

export const AdvisorObservationReason = Schema.Literals(ADVISOR_OBSERVATION_REASONS);
export type AdvisorObservationReason = typeof AdvisorObservationReason.Type;

/**
 * The only shape an advisor evaluation may return.
 *
 * Silence is first-class: an advisor forced to say something on every evaluation
 * becomes noise and burns its allowance. Advice must carry a non-empty message
 * and a severity, and output that does not fit this shape is discarded rather
 * than salvaged - a lenient parse would let the model bypass the guard rules by
 * emitting free text.
 */
export const AdvisorVerdict = Schema.Union([
  Schema.Struct({ verdict: Schema.Literal("silent") }),
  Schema.Struct({
    verdict: Schema.Literal("advise"),
    severity: AdvisorSeverity,
    message: TrimmedNonEmptyString,
  }),
]);
export type AdvisorVerdict = typeof AdvisorVerdict.Type;
