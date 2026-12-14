// FILE: runtimeModelCapabilities.ts
// Purpose: Bridges runtime-discovered model metadata into composer capabilities without replacing static defaults wholesale.
// Layer: Chat composer helpers
// Exports: runtime model lookup and Codex capability overrides derived from provider discovery responses.

import {
  MODEL_CAPABILITIES_INDEX,
  type EffortOption,
  type ModelCapabilities,
  type ProviderKind,
  type ProviderModelDescriptor,
  type ProviderOptionDescriptor,
} from "@synara/contracts";
import {
  getClaudeContextWindowSuffix,
  getDefaultEffort,
  getModelCapabilities,
  isClaudeFloatingModelAlias,
  normalizeModelSlug,
  resolveSelectableModel,
  stripClaudeContextWindowSuffix,
  type SelectableModelOption,
  trimOrNull,
} from "@synara/shared/model";
import { normalizeCursorModelVariantBaseId } from "../../cursorModelVariants";
import { normalizeClaudeModelOptionSlug } from "../../providerModelOptions";

function runtimeEffortLabel(value: string): string {
  switch (value) {
    case "none":
      return "None";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Extra High";
    case "max":
      return "Max";
    default:
      return value
        .split(/[-_\s]+/u)
        .filter((segment) => segment.length > 0)
        .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
        .join(" ");
  }
}

// Matches persisted support metadata to the model that will actually be sent.
export function matchesPersistedClaudeModel(
  storedModel: string,
  selectedModel: string,
  modelOptions: ReadonlyArray<SelectableModelOption>,
): boolean {
  if (storedModel === selectedModel) return true;
  if (!isClaudeFloatingModelAlias(storedModel)) return false;
  const resolved =
    resolveSelectableModel("claudeAgent", storedModel, modelOptions) ??
    normalizeModelSlug(storedModel, "claudeAgent");
  return resolved === selectedModel;
}

// Matches the selected model to its runtime descriptor after provider-specific normalization.
export function resolveRuntimeModelDescriptor(input: {
  provider: ProviderKind;
  model: string | null | undefined;
  runtimeModels: ReadonlyArray<ProviderModelDescriptor> | null | undefined;
}): ProviderModelDescriptor | undefined {
  const { provider, model, runtimeModels } = input;
  if (!runtimeModels?.length) {
    return undefined;
  }

  const normalizedModel = normalizeModelSlug(model, provider) ?? trimOrNull(model);
  if (!normalizedModel) {
    return undefined;
  }

  const exactMatch = runtimeModels.find((candidate) => {
    const normalizedCandidate = normalizeModelSlug(candidate.slug, provider) ?? candidate.slug;
    const normalizedResolvedModel =
      normalizeModelSlug(candidate.resolvedModel, provider) ?? candidate.resolvedModel;
    if (normalizedCandidate === normalizedModel || normalizedResolvedModel === normalizedModel) {
      return true;
    }
    return (
      provider === "cursor" &&
      normalizeCursorModelVariantBaseId(normalizedCandidate) ===
        normalizeCursorModelVariantBaseId(normalizedModel)
    );
  });
  if (exactMatch || provider !== "claudeAgent" || getClaudeContextWindowSuffix(model)) {
    return exactMatch;
  }

  // The Claude picker hides context qualifiers and may replace an alias with
  // a newer resolved id. Use the same projection to recover its metadata,
  // while preserving exact matches and explicitly qualified selections above.
  return runtimeModels.find(
    (candidate) => normalizeClaudeModelOptionSlug(candidate) === normalizedModel,
  );
}

// Older hosts publish Claude effort descriptors without a default. Composer normalization
// drops the default level, so without it an unset effort reads as the first level.
function withClaudeEffortDefault(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  defaultEffort: string | null,
): ReadonlyArray<ProviderOptionDescriptor> {
  if (!defaultEffort) return descriptors;
  return descriptors.map((descriptor) =>
    descriptor.type === "select" &&
    descriptor.id === "effort" &&
    !descriptor.options.some((option) => option.isDefault) &&
    descriptor.options.some((option) => option.id === defaultEffort)
      ? {
          ...descriptor,
          options: descriptor.options.map((option) =>
            option.id === defaultEffort ? { ...option, isDefault: true as const } : option,
          ),
        }
      : descriptor,
  );
}

// Reuses static capability flags but lets runtime-discovered models override exposed effort menus.
export function getRuntimeAwareModelCapabilities(input: {
  provider: ProviderKind;
  model: string | null | undefined;
  runtimeModel?: ProviderModelDescriptor | undefined;
}): ModelCapabilities {
  const staticCapabilities = getModelCapabilities(input.provider, input.model);
  // Runtime discovery is authoritative when available; the static table is only a startup fallback.
  const supportsFastMode =
    input.provider === "claudeAgent"
      ? (input.runtimeModel?.supportsFastMode ?? staticCapabilities.supportsFastMode)
      : (input.provider === "codex" || input.provider === "cursor" || input.provider === "devin") &&
          input.runtimeModel
        ? input.runtimeModel.supportsFastMode === true
        : staticCapabilities.supportsFastMode;
  const supportsThinkingToggle =
    input.runtimeModel?.supportsThinkingToggle ?? staticCapabilities.supportsThinkingToggle;
  const contextWindowOptions =
    input.runtimeModel?.contextWindowOptions?.map((option) => ({
      value: option.value,
      label: option.label,
      ...(option.isDefault === true ? { isDefault: true as const } : {}),
    })) ?? staticCapabilities.contextWindowOptions;
  const optionDescriptors =
    input.runtimeModel?.optionDescriptors ?? staticCapabilities.optionDescriptors;
  // Ignore the synthetic choice left in catalogs from the previous adapter.
  const runtimeEfforts =
    input.provider === "claudeAgent"
      ? input.runtimeModel?.supportedReasoningEfforts?.filter(
          (effort) => effort.value !== "default",
        )
      : input.runtimeModel?.supportedReasoningEfforts;
  // Providers with dynamic catalogs, including Droid, expose model-specific effort ladders here.
  //
  // Claude's explicitly catalogued ladders carry Synara-only prompt modes
  // (`ultrathink`, `ultracode`) that discovery does not report. Newer models
  // may borrow a family ladder while discovery is pending; once it arrives,
  // the model's own reported ladder must replace that borrowed fallback.
  const normalizedClaudeModel =
    input.provider === "claudeAgent" ? normalizeModelSlug(input.model, "claudeAgent") : null;
  const keepsCuratedClaudeEfforts =
    normalizedClaudeModel !== null &&
    staticCapabilities.reasoningEffortLevels.length > 0 &&
    Object.hasOwn(
      MODEL_CAPABILITIES_INDEX.claudeAgent,
      stripClaudeContextWindowSuffix(normalizedClaudeModel),
    );
  if (runtimeEfforts === undefined || (runtimeEfforts.length > 0 && keepsCuratedClaudeEfforts)) {
    let resolvedOptionDescriptors = optionDescriptors;
    if (input.provider === "claudeAgent" && resolvedOptionDescriptors) {
      const reportedDefault = trimOrNull(input.runtimeModel?.defaultReasoningEffort);
      resolvedOptionDescriptors = withClaudeEffortDefault(
        resolvedOptionDescriptors,
        reportedDefault && reportedDefault !== "default"
          ? reportedDefault
          : getDefaultEffort(staticCapabilities),
      );
    }
    return {
      ...staticCapabilities,
      ...(resolvedOptionDescriptors ? { optionDescriptors: resolvedOptionDescriptors } : {}),
      supportsFastMode,
      supportsThinkingToggle,
      contextWindowOptions,
    };
  }

  const staticDefaultEffort = getDefaultEffort(staticCapabilities);
  const reportedDefaultEffort = trimOrNull(input.runtimeModel?.defaultReasoningEffort);
  const runtimeDefaultEffort =
    (input.provider === "claudeAgent" && reportedDefaultEffort === "default"
      ? null
      : reportedDefaultEffort) ??
    (staticDefaultEffort && runtimeEfforts.some((effort) => effort.value === staticDefaultEffort)
      ? staticDefaultEffort
      : null);

  const runtimeOptions: EffortOption[] = runtimeEfforts.map((effort) => {
    const description = trimOrNull(effort.description);
    return {
      value: effort.value,
      label: trimOrNull(effort.label) ?? runtimeEffortLabel(effort.value),
      ...(description ? { description } : {}),
      ...(effort.value === runtimeDefaultEffort ? { isDefault: true as const } : {}),
    };
  });

  if (input.provider === "opencode") {
    return {
      ...staticCapabilities,
      ...(optionDescriptors ? { optionDescriptors } : {}),
      variantOptions: runtimeOptions,
      supportsThinkingToggle,
      contextWindowOptions,
    };
  }

  return {
    ...staticCapabilities,
    ...(optionDescriptors
      ? {
          optionDescriptors:
            input.provider === "claudeAgent"
              ? withClaudeEffortDefault(optionDescriptors, runtimeDefaultEffort)
              : optionDescriptors,
        }
      : {}),
    supportsFastMode,
    supportsThinkingToggle,
    contextWindowOptions,
    reasoningEffortLevels: runtimeOptions,
    ...(input.provider === "claudeAgent"
      ? {
          promptInjectedEffortLevels: staticCapabilities.promptInjectedEffortLevels.filter(
            (value) => runtimeOptions.some((option) => option.value === value),
          ),
        }
      : {}),
  };
}
