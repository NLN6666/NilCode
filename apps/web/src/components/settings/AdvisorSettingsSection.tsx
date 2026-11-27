// FILE: AdvisorSettingsSection.tsx
// Purpose: Device-owned advisor profile management under Models settings.
// Layer: Settings UI components
// Depends on: server settings (advisor) and advisorSettings.logic

import {
  DEFAULT_ADVISOR_PROFILE,
  PROVIDER_DISPLAY_NAMES,
  type AdvisorModelSelection,
  type AdvisorProfile,
  type ServerUpdateSettingsInput,
} from "@synara/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useRef, useState, type FormEvent } from "react";

import {
  getProviderInstanceOptions,
  useAppSettings,
  type ProviderInstanceOption,
} from "~/appSettings";
import { resolveRuntimeModelDescriptor } from "~/components/chat/runtimeModelCapabilities";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  dialogFieldLabelClassName,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { SelectItem } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { useProviderModelCatalog } from "~/hooks/useProviderModelCatalog";
import { serverQueryKeys, serverSettingsQueryOptions } from "~/lib/serverReactQuery";
import { ensureNativeApi } from "~/nativeApi";
import {
  advisorEffortOptions,
  advisorEffortValue,
  advisorExplicitEffort,
  advisorModelChoices,
  advisorModelValue,
  advisorSelectionForAccount,
  parseAdvisorModelValue,
  withAdvisorDefaultEffort,
  withAdvisorEffort,
  type AdvisorProvider,
} from "./advisorSettings.logic";
import { SettingsSelectControl } from "./SettingControls";
import {
  SettingsEmptyState,
  SettingsListRow,
  SettingsRow,
  SettingsSection,
} from "./SettingsPanelPrimitives";
import { useTranslation } from "~/i18n";
import { resolveServerAdvisorProfiles } from "@synara/shared/serverSettings";

type AdvisorSettingsPatch = NonNullable<ServerUpdateSettingsInput["advisor"]>;
type AdvisorAccount = ProviderInstanceOption & { readonly provider: AdvisorProvider };

const MODEL_DEFAULT_EFFORT = "__model_default__";
const ADVISOR_PROVIDERS: ReadonlyArray<AdvisorProvider> = ["codex", "claudeAgent"];
const TRIGGER_LABELS = {
  turn: "settings:advisor_triggerTurn",
  live: "settings:advisor_triggerLive",
} as const;
const DELIVERY_LABELS = {
  suggest: "settings:advisor_deliverySuggest",
  steer: "settings:advisor_deliverySteer",
  continue: "settings:advisor_deliveryContinue",
} as const;
const CONTEXT_LABELS = {
  activity: "settings:advisor_contextActivity",
  diff: "settings:advisor_contextDiff",
  workspace: "settings:advisor_contextWorkspace",
} as const;
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: "settings:advisor_effortNone",
  minimal: "settings:advisor_effortMinimal",
  low: "settings:advisor_effortLow",
  medium: "settings:advisor_effortMedium",
  high: "settings:advisor_effortHigh",
  xhigh: "settings:advisor_effortExtraHigh",
  max: "settings:advisor_effortMax",
};

function accountLabel(account: AdvisorAccount): string {
  return `${PROVIDER_DISPLAY_NAMES[account.provider]} / ${account.label}`;
}

export function AdvisorSettingsSection() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const serverSettingsQuery = useQuery(serverSettingsQueryOptions());
  const { settings } = useAppSettings();
  const advisor = serverSettingsQuery.data?.advisor;
  const [editor, setEditor] = useState<{ profile: AdvisorProfile; creating: boolean } | null>(null);
  const [deleting, setDeleting] = useState<AdvisorProfile | null>(null);
  const accounts = useMemo(
    () =>
      getProviderInstanceOptions(settings)
        .filter(
          (account): account is AdvisorAccount =>
            account.provider === "codex" || account.provider === "claudeAgent",
        )
        .map((account) => ({
          ...account,
          enabled: account.enabled && !settings.disabledProviders.includes(account.provider),
        })),
    [settings],
  );
  const mutation = useMutation({
    mutationFn: (patch: AdvisorSettingsPatch) =>
      ensureNativeApi().server.updateSettings({ advisor: patch }),
    onSuccess: (updated) => queryClient.setQueryData(serverQueryKeys.settings(), updated),
  });

  async function patchAdvisor(patch: AdvisorSettingsPatch): Promise<boolean> {
    try {
      await mutation.mutateAsync(patch);
      return true;
    } catch {
      // Keep the editor, profile, and confirmed cache intact so the user can retry.
      return false;
    }
  }

  const error = mutation.isError ? t("settings:advisor_updateFailed") : null;
  if (!advisor || !serverSettingsQuery.data) {
    if (!serverSettingsQuery.isError) return null;
    return (
      <SettingsSection title="settings:advisor_title">
        <SettingsEmptyState tone="destructive" layout="status">
          <span role="alert">{t("settings:advisor_loadFailed")}</span>
        </SettingsEmptyState>
      </SettingsSection>
    );
  }

  const profiles = resolveServerAdvisorProfiles(serverSettingsQuery.data);

  return (
    <SettingsSection title="settings:advisor_title">
      <SettingsRow
        title="settings:advisor_enabledTitle"
        anchorKey="models:advisor-enabled"
        description="settings:advisor_enabledDescription"
        control={
          <Switch
            checked={advisor.enabled}
            disabled={mutation.isPending}
            aria-label={t("settings:advisor_enabledAriaLabel")}
            onCheckedChange={(enabled) => void patchAdvisor({ enabled })}
          />
        }
      />
      <SettingsRow
        title="settings:advisor_profilesTitle"
        anchorKey="models:advisor-profiles"
        description="settings:advisor_profilesDescription"
        status={profiles.length >= 16 ? t("settings:advisor_profileLimit") : undefined}
        control={
          <Button
            variant="outline"
            size="sm"
            disabled={mutation.isPending || profiles.length >= 16}
            onClick={() => {
              mutation.reset();
              setEditor({
                creating: true,
                profile: {
                  ...DEFAULT_ADVISOR_PROFILE,
                  id: crypto.randomUUID(),
                  name: t("settings:advisor_newProfileName"),
                  trigger: "turn",
                  delivery: "suggest",
                  modelSelection: {
                    ...DEFAULT_ADVISOR_PROFILE.modelSelection,
                    instanceId:
                      DEFAULT_ADVISOR_PROFILE.modelSelection.instanceId ??
                      DEFAULT_ADVISOR_PROFILE.modelSelection.provider,
                  },
                },
              });
            }}
          >
            {t("settings:advisor_add")}
          </Button>
        }
      />
      {profiles.length === 0 ? (
        <p className="px-4 py-4 text-ui text-muted-foreground">{t("settings:advisor_empty")}</p>
      ) : null}
      {profiles.map((profile) => {
        const selection = profile.modelSelection;
        const instanceId = selection.instanceId ?? selection.provider;
        const account = accounts.find(
          (candidate) =>
            candidate.provider === selection.provider && candidate.instanceId === instanceId,
        );
        const label = account
          ? accountLabel(account)
          : `${PROVIDER_DISPLAY_NAMES[selection.provider]} / ${instanceId}`;
        return (
          <SettingsListRow
            key={profile.id}
            title={profile.name}
            description={`${label} · ${selection.model}`}
            actions={
              <>
                <Switch
                  checked={profile.enabled}
                  disabled={mutation.isPending}
                  aria-label={t("settings:advisor_enableProfile", { name: profile.name })}
                  onCheckedChange={(enabled) =>
                    void patchAdvisor({
                      upsertProfile: {
                        ...profile,
                        enabled,
                        modelSelection: { ...selection, instanceId },
                      },
                    })
                  }
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={mutation.isPending}
                  aria-label={t("settings:advisor_editProfile", { name: profile.name })}
                  onClick={() => {
                    mutation.reset();
                    setEditor({ profile, creating: false });
                  }}
                >
                  {t("settings:advisor_edit")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={mutation.isPending}
                  aria-label={t("settings:advisor_deleteProfile", { name: profile.name })}
                  onClick={() => {
                    mutation.reset();
                    setDeleting(profile);
                  }}
                >
                  {t("settings:advisor_delete")}
                </Button>
              </>
            }
          />
        );
      })}
      {error && !editor && !deleting ? (
        <p role="alert" className="px-4 py-3 text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      {editor ? (
        <AdvisorProfileEditor
          key={editor.profile.id}
          profile={editor.profile}
          creating={editor.creating}
          accounts={accounts}
          pending={mutation.isPending}
          error={error}
          onClose={() => {
            if (!mutation.isPending) setEditor(null);
          }}
          onSave={async (profile) => {
            if (await patchAdvisor({ upsertProfile: profile })) setEditor(null);
          }}
        />
      ) : null}
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !mutation.isPending) setDeleting(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("settings:advisor_deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings:advisor_deleteDescription", { name: deleting?.name ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {error ? (
            <p role="alert" className="px-4 py-2 text-ui-sm text-destructive">
              {error}
            </p>
          ) : null}
          <AlertDialogFooter>
            <Button
              variant="outline"
              disabled={mutation.isPending}
              onClick={() => setDeleting(null)}
            >
              {t("common:form_cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={mutation.isPending}
              onClick={() => {
                if (!deleting) return;
                void patchAdvisor({ removeProfileId: deleting.id }).then((saved) => {
                  if (saved) setDeleting(null);
                });
              }}
            >
              {t("settings:advisor_delete")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}

function AdvisorProfileEditor({
  profile,
  creating,
  accounts,
  pending,
  error,
  onClose,
  onSave,
}: {
  profile: AdvisorProfile;
  creating: boolean;
  accounts: ReadonlyArray<AdvisorAccount>;
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (profile: AdvisorProfile) => Promise<void>;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const [draft, setDraft] = useState<AdvisorProfile>(() => ({
    ...profile,
    modelSelection: {
      ...profile.modelSelection,
      instanceId: profile.modelSelection.instanceId ?? profile.modelSelection.provider,
    },
  }));
  const rememberedSelections = useRef<Partial<Record<string, AdvisorModelSelection>>>({
    [draft.modelSelection.instanceId ?? draft.modelSelection.provider]: draft.modelSelection,
  });
  const selection = draft.modelSelection;
  const instanceId = selection.instanceId ?? selection.provider;
  const selectedAccount = accounts.find(
    (account) => account.provider === selection.provider && account.instanceId === instanceId,
  );
  const accountAvailable = selectedAccount?.enabled === true;
  const modelHintByProvider = useMemo(
    () => ({ [selection.provider]: selection.model }),
    [selection.provider, selection.model],
  );
  const catalog = useProviderModelCatalog({
    selectedProvider: selection.provider,
    selectedProviderInstanceId: instanceId,
    discoveryEnabled: accountAvailable,
    prefetchProviders: ADVISOR_PROVIDERS,
    modelHintByProvider,
  });
  const modelOptions = advisorModelChoices(
    selection,
    selectedAccount ? (catalog.modelOptionsByProviderInstance[instanceId] ?? []) : [],
  );
  // Never borrow another account's descriptors or effort ladder.
  const runtimeModels = selectedAccount
    ? catalog.runtimeModelsByProviderInstance[instanceId]
    : undefined;
  const runtimeModel = resolveRuntimeModelDescriptor({
    provider: selection.provider,
    model: selection.model,
    runtimeModels,
  });
  const efforts = advisorEffortOptions(selection, runtimeModel);
  const explicitEffort = advisorExplicitEffort(selection);
  const selectedModel = modelOptions.find((option) => option.slug === selection.model);
  const defaultEffort = advisorEffortValue(withAdvisorDefaultEffort(selection), runtimeModel);
  const effortLabel = (value: string, fallback = value) => {
    const key = EFFORT_LABELS[value];
    return key ? t(key) : fallback;
  };

  function updateSelection(next: AdvisorModelSelection) {
    rememberedSelections.current[next.instanceId ?? next.provider] = next;
    setDraft((current) => ({ ...current, modelSelection: next }));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending || !draft.name.trim() || !accountAvailable || !selection.model.trim()) return;
    void onSave({ ...draft, name: draft.name.trim() });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-xl" showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>
            {t(creating ? "settings:advisor_createTitle" : "settings:advisor_editTitle")}
          </DialogTitle>
          <DialogDescription>{t("settings:advisor_editorDescription")}</DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form id={formId} onSubmit={submit} className="space-y-4 text-ui">
            <fieldset disabled={pending} className="space-y-4">
              <label className="block space-y-1.5">
                <span className={dialogFieldLabelClassName}>{t("settings:advisor_name")}</span>
                <Input
                  value={draft.name}
                  aria-label={t("settings:advisor_name")}
                  required
                  maxLength={80}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, name: event.target.value }))
                  }
                />
              </label>
              <div className="space-y-1.5">
                <div className={dialogFieldLabelClassName}>{t("settings:advisor_account")}</div>
                <SettingsSelectControl
                  value={instanceId}
                  ariaLabel={t("settings:advisor_account")}
                  triggerClassName="w-full"
                  valueContent={
                    selectedAccount
                      ? accountLabel(selectedAccount)
                      : `${PROVIDER_DISPLAY_NAMES[selection.provider]} / ${instanceId}`
                  }
                  onValueChange={(value) => {
                    const account = accounts.find((candidate) => candidate.instanceId === value);
                    if (!account?.enabled) return;
                    updateSelection(
                      advisorSelectionForAccount({
                        current: selection,
                        provider: account.provider,
                        instanceId: account.instanceId,
                        models: catalog.modelOptionsByProviderInstance[account.instanceId] ?? [],
                        runtimeModels: catalog.runtimeModelsByProviderInstance[account.instanceId],
                        remembered: rememberedSelections.current[account.instanceId],
                      }),
                    );
                  }}
                >
                  {accounts.map((account) => (
                    <SelectItem
                      hideIndicator
                      key={account.instanceId}
                      value={account.instanceId}
                      disabled={!account.enabled}
                    >
                      {accountLabel(account)}
                    </SelectItem>
                  ))}
                  {!selectedAccount ? (
                    <SelectItem hideIndicator value={instanceId} disabled>
                      {PROVIDER_DISPLAY_NAMES[selection.provider]} / {instanceId}
                    </SelectItem>
                  ) : null}
                </SettingsSelectControl>
                {!accountAvailable ? (
                  <p role="status" className="text-ui-sm text-destructive">
                    {t("settings:advisor_accountUnavailable")}
                  </p>
                ) : null}
              </div>
              <div className="space-y-1.5">
                <div className={dialogFieldLabelClassName}>{t("settings:advisor_modelTitle")}</div>
                <SettingsSelectControl
                  value={selection.model ? advisorModelValue(selection) : null}
                  ariaLabel={t("settings:advisor_modelAriaLabel")}
                  triggerClassName="w-full"
                  valueContent={
                    selectedModel?.name || selection.model || t("settings:advisor_chooseModel")
                  }
                  onValueChange={(value) => {
                    const option = modelOptions.find(
                      (candidate) =>
                        advisorModelValue({
                          provider: candidate.provider,
                          model: candidate.slug,
                        }) === value,
                    );
                    if (!option) return;
                    const next = parseAdvisorModelValue(
                      value,
                      selection,
                      modelOptions,
                      resolveRuntimeModelDescriptor({
                        provider: selection.provider,
                        model: option.slug,
                        runtimeModels,
                      }),
                    );
                    if (next) updateSelection(next);
                  }}
                >
                  {modelOptions.map((option) => (
                    <SelectItem
                      hideIndicator
                      key={option.slug}
                      value={advisorModelValue({ provider: option.provider, model: option.slug })}
                    >
                      {option.name}
                    </SelectItem>
                  ))}
                </SettingsSelectControl>
                <p className="text-ui-sm text-muted-foreground">
                  {t("settings:advisor_modelDescription")}
                </p>
              </div>
              {efforts.length > 0 || explicitEffort !== undefined ? (
                <div className="space-y-1.5">
                  <div className={dialogFieldLabelClassName}>
                    {t("settings:advisor_effortTitle")}
                  </div>
                  <SettingsSelectControl
                    value={explicitEffort ?? MODEL_DEFAULT_EFFORT}
                    ariaLabel={t("settings:advisor_effortAriaLabel")}
                    triggerClassName="w-full"
                    valueContent={
                      explicitEffort !== undefined
                        ? effortLabel(explicitEffort)
                        : t("settings:models_modelDefault")
                    }
                    onValueChange={(value) =>
                      updateSelection(
                        value === MODEL_DEFAULT_EFFORT
                          ? withAdvisorDefaultEffort(selection)
                          : withAdvisorEffort(selection, value, runtimeModel),
                      )
                    }
                  >
                    <SelectItem hideIndicator value={MODEL_DEFAULT_EFFORT}>
                      {t("settings:models_modelDefault")}
                      {defaultEffort ? ` · ${effortLabel(defaultEffort)}` : ""}
                    </SelectItem>
                    {efforts.map((effort) => (
                      <SelectItem hideIndicator key={effort.value} value={effort.value}>
                        {effortLabel(effort.value, effort.label)}
                      </SelectItem>
                    ))}
                    {explicitEffort !== undefined &&
                    !efforts.some((effort) => effort.value === explicitEffort) ? (
                      <SelectItem hideIndicator value={explicitEffort} disabled>
                        {t("settings:advisor_savedEffort", { effort: explicitEffort })}
                      </SelectItem>
                    ) : null}
                  </SettingsSelectControl>
                  <p className="text-ui-sm text-muted-foreground">
                    {t("settings:advisor_effortDescription")}
                  </p>
                </div>
              ) : null}
              <label className="block space-y-1.5">
                <span className={dialogFieldLabelClassName}>
                  {t("settings:advisor_instructions")}
                </span>
                <Textarea
                  value={draft.instructions}
                  aria-label={t("settings:advisor_instructions")}
                  maxLength={8_000}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, instructions: event.target.value }))
                  }
                />
              </label>
              <label className="flex items-center justify-between gap-3">
                <span className={dialogFieldLabelClassName}>
                  {t("settings:advisor_profileEnabled")}
                </span>
                <Switch
                  checked={draft.enabled}
                  aria-label={t("settings:advisor_profileEnabled")}
                  onCheckedChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
                />
              </label>
              <div className="space-y-1.5">
                <div className={dialogFieldLabelClassName}>{t("settings:advisor_trigger")}</div>
                <SettingsSelectControl
                  value={draft.trigger}
                  ariaLabel={t("settings:advisor_trigger")}
                  triggerClassName="w-full"
                  valueContent={t(TRIGGER_LABELS[draft.trigger])}
                  onValueChange={(value) => {
                    if (value === "turn" || value === "live")
                      setDraft((current) => ({ ...current, trigger: value }));
                  }}
                >
                  {(["turn", "live"] as const).map((value) => (
                    <SelectItem hideIndicator key={value} value={value}>
                      {t(TRIGGER_LABELS[value])}
                    </SelectItem>
                  ))}
                </SettingsSelectControl>
                <p className="text-ui-sm text-muted-foreground">
                  {t("settings:advisor_triggerDescription")}
                </p>
              </div>
              <div className="space-y-1.5">
                <div className={dialogFieldLabelClassName}>{t("settings:advisor_delivery")}</div>
                <SettingsSelectControl
                  value={draft.delivery}
                  ariaLabel={t("settings:advisor_delivery")}
                  triggerClassName="w-full"
                  valueContent={t(DELIVERY_LABELS[draft.delivery])}
                  onValueChange={(value) => {
                    if (value === "suggest" || value === "steer" || value === "continue")
                      setDraft((current) => ({ ...current, delivery: value }));
                  }}
                >
                  {(["suggest", "steer", "continue"] as const).map((value) => (
                    <SelectItem hideIndicator key={value} value={value}>
                      {t(DELIVERY_LABELS[value])}
                    </SelectItem>
                  ))}
                </SettingsSelectControl>
                <p className="text-ui-sm text-muted-foreground">
                  {t("settings:advisor_deliveryDescription")}
                </p>
              </div>
              <div className="space-y-1.5">
                <div className={dialogFieldLabelClassName}>{t("settings:advisor_context")}</div>
                <SettingsSelectControl
                  value={draft.context}
                  ariaLabel={t("settings:advisor_context")}
                  triggerClassName="w-full"
                  valueContent={t(CONTEXT_LABELS[draft.context])}
                  onValueChange={(value) => {
                    if (value === "activity" || value === "diff" || value === "workspace")
                      setDraft((current) => ({ ...current, context: value }));
                  }}
                >
                  {(["activity", "diff", "workspace"] as const).map((value) => (
                    <SelectItem hideIndicator key={value} value={value}>
                      {t(CONTEXT_LABELS[value])}
                    </SelectItem>
                  ))}
                </SettingsSelectControl>
                <p className="text-ui-sm text-muted-foreground">
                  {t("settings:advisor_contextDescription")}
                </p>
              </div>
            </fieldset>
            {error ? (
              <p role="alert" className="text-ui-sm text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={pending} onClick={onClose}>
            {t("common:form_cancel")}
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={pending || !draft.name.trim() || !accountAvailable || !selection.model.trim()}
          >
            {t(pending ? "common:saving" : "settings:advisor_save")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
