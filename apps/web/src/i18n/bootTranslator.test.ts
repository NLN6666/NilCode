import { describe, expect, it } from "vitest";
import enCommon from "../../../../packages/shared/src/locales/en/common.json";
import esCommon from "../../../../packages/shared/src/locales/es/common.json";
import zhCnCommon from "../../../../packages/shared/src/locales/zh-CN/common.json";

import { translateBootMessage } from "./bootTranslator";

const EXPECTED_KEYS = [
  "signedOutSynara",
  "sessionClosed",
  "thisBrowserNoLongerControlsSynara",
  "theSessionAndItsLiveConnectionsWereRevokedTo",
  "pairingFailedSynara",
  "securePairingInterrupted",
  "thisPairingLinkCouldNotBeUsed",
  "theLinkMayBeIncompleteExpiredOrAlreadyUsed",
] as const;

describe("bootTranslator", () => {
  it("keeps bootstrap fallback copy in sync with every shared common catalog", () => {
    const catalogs = { en: enCommon, es: esCommon, "zh-CN": zhCnCommon } as const;
    for (const [locale, catalog] of Object.entries(catalogs) as Array<
      [keyof typeof catalogs, Record<string, string>]
    >) {
      for (const key of EXPECTED_KEYS) {
        expect(translateBootMessage(`common:${key}`, locale)).toBe(catalog[key]);
      }
    }
  });
});
