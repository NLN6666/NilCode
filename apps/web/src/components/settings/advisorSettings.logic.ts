// FILE: advisorSettings.logic.ts
// Purpose: Account-local model choices and reasoning levels for advisor profiles.
// Layer: Settings UI helpers
//
// The advisor is restricted to Codex and Claude because they are the only
// providers with native turn steering. Everywhere else a steer degrades to
// interrupt-and-requeue, which discards the very turn the advisor was trying to
// correct - so "advise mid-turn" would mean "destroy the work" instead.
//
import {
  CLAUDE_CODE_EFFORT_OPTIONS,
  DEFAULT_MODEL_BY_PROVIDER,
  MODEL_OPTIONS_BY_PROVIDER,
  type AdvisorModelSelection,
  type ClaudeCodeEffort,
  type EffortOption,
  type ProviderModelDescriptor,
} from "@synara/contracts";
import {
  getRuntimeAwareModelCapabilities,
  resolveRuntimeModelDescriptor,
} from "~/components/chat/runtimeModelCapabilities";

const ADVISOR_PROVIDERS = ["codex", "claudeAgent"] as const;

export type AdvisorProvider = (typeof ADVISOR_PROVIDERS)[number];

export interface AdvisorModelOption {
  readonly provider: AdvisorProvider;
  readonly slug: string;
  readonly name: string;
}

export const ADVISOR_MODEL_OPTIONS: ReadonlyArray<AdvisorModelOption> = ADVISOR_PROVIDERS.flatMap(
  (provider) =>
    MODEL_OPTIONS_BY_PROVIDER[provider].map((option) => ({
      provider,
      slug: option.slug,
      name: option.name,
    })),
);

export function advisorModelValue(selection: AdvisorModelSelection): string {
  return `${selection.provider}:${selection.model}`;
}

/** Preserve an existing selection even while its account's catalog is unavailable. */
export function advisorModelChoices(
  selection: AdvisorModelSelection,
  accountModels: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
): ReadonlyArray<AdvisorModelOption> {
  const options = accountModels.map((option) => ({
    provider: selection.provider,
    slug: option.slug,
    name: option.name,
  }));
  return !selection.model || options.some((option) => option.slug === selection.model)
    ? options
    : [...options, { provider: selection.provider, slug: selection.model, name: selection.model }];
}

/** A deliberate account switch must not turn another account's private model into an option. */
export function advisorSelectionForAccount(input: {
  readonly current: AdvisorModelSelection;
  readonly provider: AdvisorProvider;
  readonly instanceId: string;
  readonly models: ReadonlyArray<{ readonly slug: string }>;
  readonly runtimeModels: ReadonlyArray<ProviderModelDescriptor> | undefined;
  readonly remembered: AdvisorModelSelection | undefined;
}): AdvisorModelSelection {
  const { current, provider, instanceId, models, remembered } = input;
  if (
    remembered?.provider === provider &&
    (remembered.instanceId ?? remembered.provider) === instanceId
  ) {
    return remembered;
  }
  const retainsModel =
    current.provider === provider && models.some((model) => model.slug === current.model);
  const model = retainsModel
    ? current.model
    : (models.find((option) => option.slug === DEFAULT_MODEL_BY_PROVIDER[provider])?.slug ??
      models[0]?.slug ??
      "");
  const next: AdvisorModelSelection = retainsModel
    ? withAdvisorDefaultEffort({ ...current, instanceId })
    : { provider, instanceId, model };
  const effort = retainsModel ? advisorExplicitEffort(current) : undefined;
  return effort === undefined
    ? next
    : withAdvisorEffort(
        next,
        effort,
        resolveRuntimeModelDescriptor({
          provider,
          model,
          runtimeModels: input.runtimeModels,
        }),
      );
}

/**
 * Reasoning levels the advisor may run at: the plain API-effort ladder only.
 *
 * `prompt-prefix` levels (ultrathink) and `provider-setting` levels (ultracode)
 * are filtered out. Both steer the model into deeper autonomous work - ultracode
 * pushes it to orchestrate workflows and spawn subagents - while the advisor is
 * a read-only observer with no tools at all, so they buy nothing and bill for it.
 * Keying the filter on `controlSource` rather than on a list of names means any
 * mode level added later is excluded by default instead of having to be
 * remembered here.
 */
export function advisorEffortOptions(
  selection: AdvisorModelSelection,
  runtimeModel?: ProviderModelDescriptor,
): ReadonlyArray<EffortOption> {
  const levels = getRuntimeAwareModelCapabilities({
    provider: selection.provider,
    model: selection.model,
    runtimeModel,
  }).reasoningEffortLevels;
  return levels.filter(
    (level) =>
      (level.controlSource === undefined || level.controlSource === "api-effort") &&
      (selection.provider !== "claudeAgent" || isClaudeEffort(level.value)),
  );
}

/** The level explicitly stored on the selection, if the user has ever picked one. */
export function advisorExplicitEffort(selection: AdvisorModelSelection): string | undefined {
  return selection.provider === "codex"
    ? selection.options?.reasoningEffort
    : selection.options?.effort;
}

/** The stored level, falling back to whatever the model marks as its default. */
export function advisorEffortValue(
  selection: AdvisorModelSelection,
  runtimeModel?: ProviderModelDescriptor,
): string {
  const explicit = advisorExplicitEffort(selection);
  if (explicit !== undefined) {
    return explicit;
  }
  return (
    advisorEffortOptions(selection, runtimeModel).find((level) => level.isDefault)?.value ?? ""
  );
}

function isClaudeEffort(value: string): value is ClaudeCodeEffort {
  return (CLAUDE_CODE_EFFORT_OPTIONS as ReadonlyArray<string>).includes(value);
}

/**
 * Stores `effort` on the selection under whichever field the provider's option
 * schema uses. A value the provider cannot represent is dropped rather than
 * written, so the patch can never be rejected after the UI already looked saved.
 */
export function withAdvisorEffort(
  selection: AdvisorModelSelection,
  effort: string,
  runtimeModel?: ProviderModelDescriptor,
): AdvisorModelSelection {
  if (!advisorEffortOptions(selection, runtimeModel).some((level) => level.value === effort)) {
    return selection;
  }
  if (selection.provider === "codex") {
    return { ...selection, options: { ...selection.options, reasoningEffort: effort } };
  }
  return isClaudeEffort(effort)
    ? { ...selection, options: { ...selection.options, effort } }
    : selection;
}

/** Unpin only effort; account routing and unrelated provider options stay intact. */
export function withAdvisorDefaultEffort(selection: AdvisorModelSelection): AdvisorModelSelection {
  if (advisorExplicitEffort(selection) === undefined) return selection;
  if (selection.provider === "codex") {
    const { reasoningEffort: _effort, ...options } = selection.options ?? {};
    const { options: _options, ...base } = selection;
    return Object.keys(options).length > 0 ? { ...base, options } : base;
  }
  const { effort: _effort, ...options } = selection.options ?? {};
  const { options: _options, ...base } = selection;
  return Object.keys(options).length > 0 ? { ...base, options } : base;
}

/**
 * Returns null for any value that is not one of the offered pairs.
 *
 * Passing the current selection carries an explicitly chosen reasoning level
 * across the switch. Ladders differ per model, so a level the new model does not
 * offer is dropped instead of being sent as a value the provider would reject.
 */
export function parseAdvisorModelValue(
  value: string,
  current?: AdvisorModelSelection,
  options: ReadonlyArray<AdvisorModelOption> = ADVISOR_MODEL_OPTIONS,
  runtimeModel?: ProviderModelDescriptor,
): AdvisorModelSelection | null {
  const separatorIndex = value.indexOf(":");
  if (separatorIndex <= 0) {
    return null;
  }
  const provider = value.slice(0, separatorIndex);
  const model = value.slice(separatorIndex + 1);
  const match = options.find((option) => option.provider === provider && option.slug === model);
  if (match === undefined) {
    return null;
  }
  if (current?.provider === match.provider && current.model === match.slug) return current;
  const next: AdvisorModelSelection =
    current?.provider === match.provider
      ? withAdvisorDefaultEffort({ ...current, model: match.slug })
      : { provider: match.provider, model: match.slug };
  const carried = current === undefined ? undefined : advisorExplicitEffort(current);
  return carried === undefined ? next : withAdvisorEffort(next, carried, runtimeModel);
}
