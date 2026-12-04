import { readExecutionContext } from "~/lib/hosts/executionContext";
import type { AutomationFormState } from "~/lib/automationForm";
import {
  portableAutomationDraft,
  prepareWorkspaceAutomation,
} from "~/lib/hosts/automationWorkspace";
import { readWorkspaceFrame, workspaceRoute } from "~/lib/hosts/workspaceFrame";
import { readWorkspaceSessions } from "~/lib/hosts/workspaceSessions";
import { t as defaultTranslate, useTranslation } from "~/i18n";
import { ComputerPicker, useWorkspaceComputers } from "../hosts/ComputerPicker";
import { toastManager } from "../ui/toast";

/**
 * Resolves the route that recreates the automation draft on computer `id`.
 * Throws a user-facing message when that computer cannot take it. Module-level
 * so the component's try/catch holds no `throw` (React Compiler cannot lower one).
 */
function resolveAutomationPath(
  form: AutomationFormState,
  id: string,
  localId: string,
  frame: ReturnType<typeof readWorkspaceFrame>,
  translate: typeof defaultTranslate,
): string {
  const draft = portableAutomationDraft(form);
  if (id === localId) {
    const prepare = frame ? frame.controller.prepareAutomation : prepareWorkspaceAutomation;
    if (!prepare) throw new Error(translate("automation:computerNeedsUpdateToCreateAutomations"));
    return prepare(draft);
  }
  const session = (frame?.controller.sessions ?? readWorkspaceSessions)().find(
    (entry) => entry.host.executionScope.environmentId === id,
  );
  if (
    session?.error ||
    session?.summary?.state !== "open" ||
    !session.navigation?.prepareAutomation
  )
    throw new Error(translate("computer:picker_notConnected"));
  return workspaceRoute(id, session.navigation.prepareAutomation(draft));
}

export function AutomationComputerPicker({
  form,
  disabled,
  onMoved,
}: {
  readonly form: AutomationFormState;
  readonly disabled: boolean;
  readonly onMoved: () => void;
}) {
  const { t } = useTranslation();
  const { computers, currentId, localId, navigate } = useWorkspaceComputers();
  const context = readExecutionContext();
  if (context?.controller.capabilities.remoteConnections !== true)
    return <span>{context?.execution.label ?? t("computer:picker_thisComputer")}</span>;
  const select = (id: string) => {
    if (disabled || id === currentId) return;
    const frame = readWorkspaceFrame();
    try {
      const path = resolveAutomationPath(form, id, localId, frame, t);
      onMoved();
      navigate(path);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: t("automation:couldNotSelectComputer"),
        description: error instanceof Error ? error.message : t("computer:picker_tryAgain"),
      });
    }
  };
  return (
    <ComputerPicker
      computers={computers}
      value={currentId}
      disabled={disabled}
      purpose={t("computer:picker_runOn")}
      onChange={select}
      onManage={() => navigate("/settings?section=connections")}
    />
  );
}
