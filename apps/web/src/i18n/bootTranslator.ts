// FILE: bootTranslator.ts
// Purpose: Minimal synchronous translator for pre-React bootstrap screens so
//          `bootstrap.ts` does not pull the full localization catalog (~474 KB)
//          into the initial entry bundle. The fallback copy covers every UI locale,
//          so signed-out and pairing screens stay in the user's language.
// Layer: Web bootstrap i18n bridge
// Exports: registerBootTranslator, t, translateBootMessage

import type { UiLocale } from "@synara/contracts";

import { readLanguagePreference, resolveLocale } from "./locale";

const BOOT_FALLBACK_MESSAGES: Readonly<Record<UiLocale, Readonly<Record<string, string>>>> = {
  en: {
    "common:signedOutSynara": "Signed out · Synara",
    "common:sessionClosed": "Session closed",
    "common:thisBrowserNoLongerControlsSynara": "This browser no longer controls Synara.",
    "common:theSessionAndItsLiveConnectionsWereRevokedTo":
      "The session and its live connections were revoked. To reconnect, generate a fresh pairing link from an active owner session and open it in this browser.",
    "common:pairingFailedSynara": "Pairing failed · Synara",
    "common:securePairingInterrupted": "Secure pairing interrupted",
    "common:thisPairingLinkCouldNotBeUsed": "This pairing link could not be used.",
    "common:theLinkMayBeIncompleteExpiredOrAlreadyUsed":
      "The link may be incomplete, expired, or already used. Generate a new pairing link from the Synara server and try again.",
  },
  es: {
    "common:signedOutSynara": "Sesión cerrada · Synara",
    "common:sessionClosed": "Sesión cerrada",
    "common:thisBrowserNoLongerControlsSynara": "Este navegador ya no controla Synara.",
    "common:theSessionAndItsLiveConnectionsWereRevokedTo":
      "La sesión y sus conexiones activas se revocaron. Para volver a conectarte, genera un nuevo enlace de vinculación desde una sesión activa del propietario y ábrelo en este navegador.",
    "common:pairingFailedSynara": "Error de vinculación · Synara",
    "common:securePairingInterrupted": "Vinculación segura interrumpida",
    "common:thisPairingLinkCouldNotBeUsed": "No se pudo utilizar este enlace de vinculación.",
    "common:theLinkMayBeIncompleteExpiredOrAlreadyUsed":
      "El enlace puede estar incompleto, haber caducado o haberse utilizado. Genera un nuevo enlace de vinculación desde el servidor de Synara e inténtalo de nuevo.",
  },
  "zh-CN": {
    "common:signedOutSynara": "已退出登录 · Synara",
    "common:sessionClosed": "会话已关闭",
    "common:thisBrowserNoLongerControlsSynara": "此浏览器已无法控制 Synara。",
    "common:theSessionAndItsLiveConnectionsWereRevokedTo":
      "会话及其活动连接已被撤销。若要重新连接，请从活跃的所有者会话生成新的配对链接，并在此浏览器中打开。",
    "common:pairingFailedSynara": "配对失败 · Synara",
    "common:securePairingInterrupted": "安全配对已中断",
    "common:thisPairingLinkCouldNotBeUsed": "无法使用此配对链接。",
    "common:theLinkMayBeIncompleteExpiredOrAlreadyUsed":
      "链接可能不完整、已过期或已使用。请从 Synara 服务器生成新的配对链接后重试。",
  },
};

type BootTranslator = (message: string) => string;

let registeredTranslator: BootTranslator | null = null;

/** Registers the full `~/i18n` translator once the main application bundle initializes. */
export function registerBootTranslator(translator: BootTranslator): void {
  registeredTranslator = translator;
}

/** Looks up the bundled fallback copy for one locale, falling back to English, then the key. */
export function translateBootMessage(message: string, locale: UiLocale): string {
  return BOOT_FALLBACK_MESSAGES[locale][message] ?? BOOT_FALLBACK_MESSAGES.en[message] ?? message;
}

function bootLocale(): UiLocale {
  const navigator = globalThis.navigator;
  const languages = navigator?.languages?.length
    ? navigator.languages
    : navigator?.language
      ? [navigator.language]
      : [];
  return resolveLocale(readLanguagePreference(), languages);
}

/** Translates a pre-React bootstrap message using live i18n if loaded, else the bundled fallback. */
export function t(message: string): string {
  if (registeredTranslator !== null) {
    return registeredTranslator(message);
  }
  return translateBootMessage(message, bootLocale());
}
