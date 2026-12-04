// FILE: SettingsSidebarNav.test.tsx
// Purpose: Guards the settings sidebar search surface and its ranking index.
// Layer: Component rendering tests
// Depends on: SettingsSidebarNav, the settings search index, and React server rendering.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { setLanguagePreference, t } from "../i18n";
import { SettingsRow } from "./settings/SettingsPanelPrimitives";

import {
  SETTINGS_SEARCH_ENTRIES,
  rankSettingsSearchEntries,
  settingsSearchEntryTarget,
  settingsSearchEntryTitle,
} from "../settingsSearchIndex";

afterEach(() => setLanguagePreference("system"));

describe("localized settings", () => {
  it("renders Chinese labels while retaining explicit navigation targets", () => {
    setLanguagePreference("zh-CN");
    const html = renderToStaticMarkup(
      <SettingsRow
        id="setting-default-provider"
        title="settings:changed_defaultProvider"
        description="settings:chooseTheProviderUsedForNewChatsAgentCodex"
      />,
    );
    expect(html).toContain('id="setting-default-provider"');
    expect(html).toContain("默认提供商");
    expect(html).toContain("选择新聊天使用的提供商");
  });

  it("finds English settings in every interface locale and Chinese settings in Chinese with stable links", () => {
    for (const language of ["en", "zh-CN", "es"] as const) {
      setLanguagePreference(language);
      const queries =
        language === "zh-CN" ? ["default provider", "默认提供商"] : ["default provider"];
      for (const query of queries) {
        const [result] = rankSettingsSearchEntries(query, 12);
        expect(result?.id).toBe("general:default-provider");
        expect(settingsSearchEntryTarget(result!)).toBe("setting-default-provider");
      }
      const languageQueries = language === "zh-CN" ? ["language", "语言"] : ["language"];
      for (const query of languageQueries) {
        const [result] = rankSettingsSearchEntries(query, 12);
        expect(result?.id).toBe("general:language");
        expect(settingsSearchEntryTarget(result!)).toBe("setting-language");
      }
    }
  });
});

function keepAwakeSearchTargets(keepAwakeAvailable: boolean) {
  return rankSettingsSearchEntries("keep computer awake", SETTINGS_SEARCH_ENTRIES.length, {
    keepAwakeAvailable,
  }).map(settingsSearchEntryTarget);
}

describe("rankSettingsSearchEntries", () => {
  beforeEach(() => setLanguagePreference("en"));
  it("returns nothing for an empty query", () => {
    expect(rankSettingsSearchEntries("", 12)).toHaveLength(0);
    expect(rankSettingsSearchEntries("   ", 12)).toHaveLength(0);
  });

  it("ranks an exact title match first", () => {
    const [top] = rankSettingsSearchEntries("theme", 12);
    expect(top?.id).toBe("appearance:theme");
  });

  it("matches on description keywords, not just titles", () => {
    const results = rankSettingsSearchEntries("wrap", 12);
    expect(results.some((entry) => entry.id === "behavior:diff-line-wrapping")).toBe(true);
  });

  it("indexes the follow-up Queue and Steer preference", () => {
    const results = rankSettingsSearchEntries("steer", 12);
    expect(results.some((entry) => entry.id === "behavior:follow-up-behavior")).toBe(true);
  });

  it("surfaces the automation run threads visibility row", () => {
    const results = rankSettingsSearchEntries("automation runs", 12);
    expect(results.some((entry) => entry.id === "general:automation-run-threads")).toBe(true);
  });

  it("includes the activity toasts notification row", () => {
    const results = rankSettingsSearchEntries("toasts", 12);
    expect(results.some((entry) => entry.id === "notifications:activity-toasts")).toBe(true);
  });

  it("indexes environment instructions and the system UI font row", () => {
    expect(SETTINGS_SEARCH_ENTRIES.map((entry) => entry.id)).toEqual(
      expect.arrayContaining(["general:environment-instructions", "appearance:system-ui-font"]),
    );
  });
  it("indexes the stacked and split diff layout preference", () => {
    const results = rankSettingsSearchEntries("stacked", 12);
    expect(results.some((entry) => entry.id === "behavior:diff-layout")).toBe(true);
  });
  it("surfaces every row in a section when searching the section label", () => {
    const results = rankSettingsSearchEntries("appearance", SETTINGS_SEARCH_ENTRIES.length);
    expect(results.some((entry) => entry.section === "appearance")).toBe(true);
  });

  it("omits desktop-only Appearance controls in a browser", () => {
    const results = rankSettingsSearchEntries("appearance", SETTINGS_SEARCH_ENTRIES.length);
    const targets = results.map(settingsSearchEntryTarget);
    expect(targets).toContain("setting-base-font-size");
    expect(targets).not.toContain("setting-app-icon");
    expect(targets).not.toContain("setting-use-custom-title-bar");
  });

  it("finds the agent keep-awake row only when the server supports it", () => {
    expect(keepAwakeSearchTargets(false)).not.toContain("setting-keep-computer-awake");
    expect(keepAwakeSearchTargets(true)).toContain("setting-keep-computer-awake");
  });

  it("respects the result limit", () => {
    expect(rankSettingsSearchEntries("e", 3)).toHaveLength(3);
  });

  it("uses explicit stable targets independently of translated titles", () => {
    const themeEntry = SETTINGS_SEARCH_ENTRIES.find((entry) => entry.id === "appearance:theme")!;
    expect(settingsSearchEntryTarget(themeEntry)).toBe("setting-theme");
    for (const entry of SETTINGS_SEARCH_ENTRIES) {
      if (entry.target == null) {
        expect(settingsSearchEntryTarget(entry)).toBeNull();
      } else {
        expect(settingsSearchEntryTarget({ ...entry, title: "重命名的设置" })).toBe(
          settingsSearchEntryTarget(entry),
        );
        expect(settingsSearchEntryTarget(entry)?.startsWith("setting-")).toBe(true);
      }
    }
  });
});

describe("account search", () => {
  const context = {
    accounts: [
      {
        instanceId: "codex_work",
        label: "Work",
        providerLabel: "Codex",
        identity: "alex@acme.dev · Acme Labs",
      },
      { instanceId: "claudeAgent", label: "Personal", providerLabel: "Claude", identity: null },
    ],
  };

  it("leads with the Accounts page for account, sign-in, and login queries", () => {
    for (const query of ["account", "sign in", "login", "second account"]) {
      const results = rankSettingsSearchEntries(query, 12, context);
      expect(results.some((entry) => entry.id === "accounts:accounts")).toBe(true);
    }
  });

  it("finds each account by name, email, or agent and opens its row", () => {
    const [byEmail] = rankSettingsSearchEntries("acme.dev", 12, context);
    expect(byEmail?.id).toBe("accounts:account:codex_work");
    expect(settingsSearchEntryTitle(byEmail!)).toBe("Codex · Work");
    expect(settingsSearchEntryTarget(byEmail!)).toBe("setting-account-codex-work");
    const byAgent = rankSettingsSearchEntries("claude personal", 12, context);
    expect(byAgent.some((entry) => entry.id === "accounts:account:claudeAgent")).toBe(true);
  });
});
