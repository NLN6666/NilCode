import "../../index.css";

import {
  DEFAULT_ADVISOR_PROFILE,
  DEFAULT_SERVER_SETTINGS_VIEW,
  resolveAdvisorProfiles,
  type AdvisorProfile,
  type ServerSettingsView,
  type ServerUpdateSettingsInput,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ server: { updateSettings: harness.update } }),
}));
vi.mock("~/appSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/appSettings")>()),
  useAppSettings: () => ({
    settings: {
      codexAccounts: [],
      codexHomePath: "",
      selectedCodexAccountId: "default",
      disabledProviders: [],
      providerInstances: {
        codex_work: {
          driver: "codex",
          displayName: "Work",
          enabled: true,
          config: {},
        },
        claude_work: {
          driver: "claudeAgent",
          displayName: "Claude Work",
          enabled: true,
          config: {},
        },
      },
    },
  }),
}));
vi.mock("~/hooks/useProviderModelCatalog", () => ({
  useProviderModelCatalog: () => ({
    modelOptionsByProviderInstance: {
      codex: [{ slug: "gpt-5.5", name: "GPT-5.5" }],
      codex_work: [
        { slug: "gpt-5.5", name: "GPT-5.5" },
        { slug: "work-review-model", name: "Work review model" },
      ],
      claudeAgent: [{ slug: "claude-opus-5", name: "Claude Opus 5" }],
      claude_work: [{ slug: "claude-work-model", name: "Claude work model" }],
    },
    runtimeModelsByProviderInstance: {
      codex_work: [
        {
          slug: "work-review-model",
          name: "Work review model",
          supportedReasoningEfforts: [
            { value: "low", label: "Low" },
            { value: "high", label: "High" },
          ],
          defaultReasoningEffort: "low",
        },
      ],
      claude_work: [
        {
          slug: "claude-work-model",
          name: "Claude work model",
          supportedReasoningEfforts: [
            { value: "low", label: "Low" },
            { value: "high", label: "High" },
          ],
          defaultReasoningEffort: "high",
        },
      ],
    },
  }),
}));

import { setLanguagePreference } from "~/i18n";
import { serverQueryKeys } from "~/lib/serverReactQuery";
import { AdvisorSettingsSection } from "./AdvisorSettingsSection";

const clients: QueryClient[] = [];
let saved: ServerSettingsView;

const existingProfile: AdvisorProfile = {
  ...DEFAULT_ADVISOR_PROFILE,
  id: "existing",
  name: "Existing reviewer",
  enabled: true,
  modelSelection: {
    provider: "codex",
    instanceId: "codex_work",
    model: "work-review-model",
    options: { reasoningEffort: "high", fastMode: true },
  },
  instructions: "Review correctness.",
  trigger: "live",
  delivery: "steer",
  context: "activity",
};

async function mount(profiles: ReadonlyArray<AdvisorProfile> | "legacy" = []) {
  saved = {
    ...DEFAULT_SERVER_SETTINGS_VIEW,
    advisor: {
      ...DEFAULT_SERVER_SETTINGS_VIEW.advisor,
      enabled: false,
      ...(profiles === "legacy" ? {} : { profiles }),
    },
  };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, enabled: false }, mutations: { retry: false } },
  });
  clients.push(client);
  client.setQueryData(serverQueryKeys.settings(), saved);
  harness.update.mockImplementation(async (input: ServerUpdateSettingsInput) => {
    const patch = input.advisor;
    const profiles = [...resolveAdvisorProfiles(saved.advisor)];
    const index = patch?.upsertProfile
      ? profiles.findIndex((profile) => profile.id === patch.upsertProfile?.id)
      : -1;
    if (patch?.upsertProfile) {
      if (index < 0) profiles.push(patch.upsertProfile);
      else profiles[index] = patch.upsertProfile;
    }
    saved = {
      ...saved,
      advisor: {
        ...saved.advisor,
        ...(patch?.enabled === undefined ? {} : { enabled: patch.enabled }),
        profiles: profiles.filter((profile) => profile.id !== patch?.removeProfileId),
      },
    };
    return saved;
  });
  await render(
    <QueryClientProvider client={client}>
      <AdvisorSettingsSection />
    </QueryClientProvider>,
  );
  return client;
}

async function choose(label: string, option: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

beforeEach(() => {
  harness.update.mockReset();
  setLanguagePreference("en");
});
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  setLanguagePreference("system");
});

describe("advisor profile management", () => {
  it("creates, edits, disables, and deletes a profile with atomic server-owned mutations", async () => {
    await mount();
    await page.getByRole("button", { name: "Add advisor", exact: true }).click();
    await page.getByRole("textbox", { name: "Advisor name" }).fill("Security reviewer");
    await choose("Provider / account", "Codex / Work");
    await choose("Advisor model", "Work review model");
    await choose("Advisor reasoning level", "High");
    await page
      .getByRole("textbox", { name: "Instructions", exact: true })
      .fill("Look for unsafe data flow.");
    await choose("Review timing", "Live activity");
    await choose("Delivery", "Continue after the turn");
    await choose("Review context", "Activity and diff");
    await page.getByRole("button", { name: "Save advisor", exact: true }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    const created = saved.advisor.profiles?.[0];
    expect(created).toMatchObject({
      name: "Security reviewer",
      enabled: true,
      modelSelection: {
        provider: "codex",
        instanceId: "codex_work",
        model: "work-review-model",
        options: { reasoningEffort: "high" },
      },
      instructions: "Look for unsafe data flow.",
      trigger: "live",
      delivery: "continue",
      context: "diff",
    });
    expect(harness.update).toHaveBeenLastCalledWith({ advisor: { upsertProfile: created } });
    expect(saved.advisor.enabled).toBe(false);

    await page.getByRole("button", { name: "Edit Security reviewer", exact: true }).click();
    await page.getByRole("textbox", { name: "Advisor name" }).fill("Security audit");
    await choose("Delivery", "Suggest only");
    await choose("Review context", "Read-only workspace tools");
    await page.getByRole("button", { name: "Save advisor", exact: true }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(saved.advisor.profiles?.[0]).toMatchObject({
      id: created?.id,
      name: "Security audit",
      modelSelection: created?.modelSelection,
      delivery: "suggest",
      context: "workspace",
    });

    await page.getByRole("switch", { name: "Enable Security audit", exact: true }).click();
    await vi.waitFor(() => expect(saved.advisor.profiles?.[0]?.enabled).toBe(false));
    await page.getByRole("button", { name: "Delete Security audit", exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect
      .element(page.getByText("No advisor profiles. Add one to start reviewing.", { exact: true }))
      .toBeVisible();
    expect(harness.update).toHaveBeenLastCalledWith({ advisor: { removeProfileId: created?.id } });
    expect(saved.advisor.profiles).toEqual([]);
  });

  it("preserves the selected account, custom model, effort, and other options during unrelated edits", async () => {
    await mount([existingProfile]);
    await page.getByRole("button", { name: "Edit Existing reviewer", exact: true }).click();
    await page
      .getByRole("textbox", { name: "Instructions", exact: true })
      .fill("Review races too.");
    await page.getByRole("button", { name: "Save advisor", exact: true }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(saved.advisor.profiles?.[0]?.modelSelection).toEqual(existingProfile.modelSelection);
  });

  it("does not import a private model or effort when switching accounts of the same provider", async () => {
    await mount([existingProfile]);
    await page.getByRole("button", { name: "Edit Existing reviewer", exact: true }).click();
    await choose("Provider / account", "Codex / Codex");
    await expect
      .element(page.getByRole("combobox", { name: "Advisor model", exact: true }))
      .toHaveTextContent("GPT-5.5");
    await page.getByRole("combobox", { name: "Advisor model", exact: true }).click();
    await expect
      .element(page.getByRole("option", { name: "Work review model", exact: true }))
      .not.toBeInTheDocument();
    await page.getByRole("option", { name: "GPT-5.5", exact: true }).click();
    await page.getByRole("button", { name: "Save advisor", exact: true }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(saved.advisor.profiles?.[0]?.modelSelection).toEqual({
      provider: "codex",
      instanceId: "codex",
      model: "gpt-5.5",
    });
  });

  it("remembers model and effort separately for each account while browsing", async () => {
    await mount([existingProfile]);
    await page.getByRole("button", { name: "Edit Existing reviewer", exact: true }).click();
    await choose("Provider / account", "Codex / Codex");
    await choose("Advisor reasoning level", "Low");
    await choose("Provider / account", "Codex / Work");
    await expect
      .element(page.getByRole("combobox", { name: "Advisor model", exact: true }))
      .toHaveTextContent("Work review model");
    await expect
      .element(page.getByRole("combobox", { name: "Advisor reasoning level", exact: true }))
      .toHaveTextContent("High");
    await choose("Provider / account", "Codex / Codex");
    await expect
      .element(page.getByRole("combobox", { name: "Advisor reasoning level", exact: true }))
      .toHaveTextContent("Low");
    await page.getByRole("button", { name: "Save advisor", exact: true }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(saved.advisor.profiles?.[0]?.modelSelection).toEqual({
      provider: "codex",
      instanceId: "codex",
      model: "gpt-5.5",
      options: { reasoningEffort: "low" },
    });
  });

  it("preserves a saved model absent from the catalog when the account is not changed", async () => {
    const profile = {
      ...existingProfile,
      modelSelection: { ...existingProfile.modelSelection, model: "retired-work-model" },
    };
    await mount([profile]);
    await page.getByRole("button", { name: "Edit Existing reviewer", exact: true }).click();
    await page
      .getByRole("textbox", { name: "Instructions", exact: true })
      .fill("Keep the saved model.");
    await page.getByRole("button", { name: "Save advisor", exact: true }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(saved.advisor.profiles?.[0]?.modelSelection).toEqual(profile.modelSelection);
  });

  it("does not borrow another provider's models, account, or effort on a provider change", async () => {
    await mount([existingProfile]);
    await page.getByRole("button", { name: "Edit Existing reviewer", exact: true }).click();
    await choose("Provider / account", "Claude / Claude Work");
    await page.getByRole("combobox", { name: "Advisor model", exact: true }).click();
    await expect
      .element(page.getByRole("option", { name: "Work review model", exact: true }))
      .not.toBeInTheDocument();
    await page.getByRole("option", { name: "Claude work model", exact: true }).click();
    await choose("Advisor reasoning level", "Low");
    await page.getByRole("button", { name: "Save advisor", exact: true }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(saved.advisor.profiles?.[0]?.modelSelection).toEqual({
      provider: "claudeAgent",
      instanceId: "claude_work",
      model: "claude-work-model",
      options: { effort: "low" },
    });
  });

  it("keeps unsaved edits visible when save fails and does not claim an optimistic success", async () => {
    const client = await mount([existingProfile]);
    harness.update.mockRejectedValue(new Error("Settings write failed"));
    await page.getByRole("button", { name: "Edit Existing reviewer", exact: true }).click();
    await page.getByRole("textbox", { name: "Advisor name" }).fill("Unsaved reviewer");
    await page.getByRole("button", { name: "Save advisor", exact: true }).click();
    await expect
      .element(page.getByRole("dialog").getByRole("alert"))
      .toHaveTextContent("Could not update advisors. Your changes were not saved. Try again.");
    await expect
      .element(page.getByRole("textbox", { name: "Advisor name" }))
      .toHaveValue("Unsaved reviewer");
    expect(
      client.getQueryData<ServerSettingsView>(serverQueryKeys.settings())?.advisor.profiles,
    ).toEqual([existingProfile]);
  });

  it("shows failed deletion without removing the profile and lets the user cancel", async () => {
    await mount([existingProfile]);
    harness.update.mockRejectedValue(new Error("Settings write failed"));
    await page.getByRole("button", { name: "Delete Existing reviewer", exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect.element(page.getByRole("alertdialog").getByRole("alert")).toBeVisible();
    expect(saved.advisor.profiles).toEqual([existingProfile]);
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect
      .element(page.getByRole("button", { name: "Edit Existing reviewer", exact: true }))
      .toBeVisible();
  });

  it("keeps a missing account explicit and refuses to fall back when saving", async () => {
    await mount([
      {
        ...existingProfile,
        modelSelection: { ...existingProfile.modelSelection, instanceId: "removed_account" },
      },
    ]);
    await page.getByRole("button", { name: "Edit Existing reviewer", exact: true }).click();
    await expect
      .element(page.getByRole("combobox", { name: "Provider / account" }))
      .toHaveTextContent("removed_account");
    await expect
      .element(page.getByRole("button", { name: "Save advisor", exact: true }))
      .toBeDisabled();
    expect(harness.update).not.toHaveBeenCalled();
  });

  it("keeps global enablement independent of per-profile enablement", async () => {
    await mount([{ ...existingProfile, enabled: false }]);
    await page.getByRole("switch", { name: "Enable the advisor", exact: true }).click();
    await vi.waitFor(() => expect(saved.advisor.enabled).toBe(true));
    expect(harness.update).toHaveBeenLastCalledWith({ advisor: { enabled: true } });
    expect(saved.advisor.profiles?.[0]?.enabled).toBe(false);
  });

  it("leaves a failed global toggle unchanged and displays the failure", async () => {
    await mount([existingProfile]);
    harness.update.mockRejectedValue(new Error("Settings write failed"));
    const toggle = page.getByRole("switch", { name: "Enable the advisor", exact: true });
    await toggle.click();
    await expect.element(page.getByRole("alert")).toBeVisible();
    expect(toggle.element().getAttribute("aria-checked")).toBe("false");
    expect(saved.advisor.enabled).toBe(false);
  });

  it("does not resurrect a deleted legacy profile", async () => {
    await mount("legacy");
    const legacy = resolveAdvisorProfiles(saved.advisor)[0]!;
    await page.getByRole("button", { name: `Delete ${legacy.name}`, exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    await expect
      .element(page.getByText("No advisor profiles. Add one to start reviewing.", { exact: true }))
      .toBeVisible();
    expect(saved.advisor.profiles).toEqual([]);
    expect(resolveAdvisorProfiles(saved.advisor)).toEqual([]);
  });
});
