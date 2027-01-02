/**
 * Telegram Mini App chrome: WebApp typings, the native BackButton stack, the
 * unsaved-changes guard, and confirm/haptic helpers shared by every screen.
 */
import { useEffect, useRef } from "react";

export interface TelegramWebApp {
  readonly initData: string;
  readonly colorScheme: "light" | "dark";
  readonly BackButton?: {
    readonly isVisible: boolean;
    show(): void;
    hide(): void;
    onClick(listener: () => void): void;
    offClick(listener: () => void): void;
  };
  ready(): void;
  expand(): void;
  isVersionAtLeast(version: string): boolean;
  /** Bot API 9.6+; an older client throws. */
  requestChat?(request: string, callback: (sent: boolean) => void): void;
  /** Bot API 6.1+; older clients warn and ignore it. */
  setHeaderColor?(color: string): void;
  setBackgroundColor?(color: string): void;
  /** Bot API 7.10+. */
  setBottomBarColor?(color: string): void;
  enableClosingConfirmation?(): void;
  disableClosingConfirmation?(): void;
  showConfirm?(message: string, callback: (confirmed: boolean) => void): void;
  onEvent(event: "themeChanged", listener: () => void): void;
  offEvent(event: "themeChanged", listener: () => void): void;
  readonly HapticFeedback?: {
    notificationOccurred(type: "error" | "success" | "warning"): void;
  };
}

declare global {
  interface Window {
    readonly Telegram?: { readonly WebApp: TelegramWebApp };
  }
}

const telegramApp = window.Telegram?.WebApp;
export const webApp = telegramApp?.initData ? telegramApp : undefined;
export const telegramReady = webApp !== undefined && webApp.initData.length > 0;
export const nativeTelegramNavigation = telegramReady && webApp?.BackButton !== undefined;

/** Whether Telegram can show its user their own people and groups to choose from. */
export const canAskInTelegram = webApp?.requestChat !== undefined && webApp.isVersionAtLeast("9.6");

/** Open the window the bot prepared as `request`. Not to be waited for: some clients never answer. */
export function askInTelegram(request: string, onChosen: () => void): void {
  webApp?.requestChat?.(request, (isChosen) => {
    if (isChosen) onChosen();
  });
}

/** Paints Telegram's own header and bars in the app's background, which the stylesheet owns. */
export function paintTelegramChrome(cssColor: string): void {
  const color = hexColor(cssColor);
  if (color === undefined) return;
  for (const paint of [
    webApp?.setHeaderColor,
    webApp?.setBackgroundColor,
    webApp?.setBottomBarColor,
  ]) {
    try {
      paint?.call(webApp, color);
    } catch {
      // An older client refuses a color it cannot set; its own stays.
    }
  }
}

/** Telegram takes `#rrggbb`; the minified stylesheet may write `#rgb`. */
function hexColor(value: string): string | undefined {
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/iu.exec(value);
  if (short !== null) {
    const [, red = "", green = "", blue = ""] = short;
    return `#${red}${red}${green}${green}${blue}${blue}`;
  }
  return /^#[0-9a-f]{6}$/iu.test(value) ? value : undefined;
}

export function notifyHaptic(type: "error" | "success" | "warning"): void {
  webApp?.HapticFeedback?.notificationOccurred(type);
}

interface NativeBackEntry {
  readonly handler: () => void;
}

/** UI layers mount in stacking order, so the last registered handler wins. */
const nativeBackStack: NativeBackEntry[] = [];
const unsavedScopes = new Set<symbol>();
let nativeBackListening = false;
let beforeUnloadListening = false;
let closingConfirmationEnabled = false;

function handleNativeBack(): void {
  nativeBackStack.at(-1)?.handler();
}

function syncNativeBackButton(): void {
  const backButton = nativeTelegramNavigation ? webApp?.BackButton : undefined;
  if (backButton === undefined) return;
  if (nativeBackStack.length > 0) {
    if (!nativeBackListening) {
      backButton.onClick(handleNativeBack);
      nativeBackListening = true;
    }
    backButton.show();
    return;
  }
  if (nativeBackListening) {
    backButton.offClick(handleNativeBack);
    nativeBackListening = false;
  }
  backButton.hide();
}

export function useTelegramBackButton(handler: (() => void) | undefined): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const enabled = handler !== undefined && nativeTelegramNavigation;
  useEffect(() => {
    if (!enabled) return;
    const entry: NativeBackEntry = { handler: () => handlerRef.current?.() };
    nativeBackStack.push(entry);
    syncNativeBackButton();
    return () => {
      const index = nativeBackStack.indexOf(entry);
      if (index !== -1) nativeBackStack.splice(index, 1);
      syncNativeBackButton();
    };
  }, [enabled]);
}

function handleBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = "";
}

function syncUnsavedChangesGuard(): void {
  const dirty = unsavedScopes.size > 0;
  if (dirty && !beforeUnloadListening) {
    window.addEventListener("beforeunload", handleBeforeUnload);
    beforeUnloadListening = true;
  } else if (!dirty && beforeUnloadListening) {
    window.removeEventListener("beforeunload", handleBeforeUnload);
    beforeUnloadListening = false;
  }

  if (!telegramReady) return;
  if (dirty && !closingConfirmationEnabled) {
    webApp?.enableClosingConfirmation?.();
    closingConfirmationEnabled = true;
  } else if (!dirty && closingConfirmationEnabled) {
    webApp?.disableClosingConfirmation?.();
    closingConfirmationEnabled = false;
  }
}

export function useUnsavedChanges(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    const id = Symbol("unsaved-changes");
    unsavedScopes.add(id);
    syncUnsavedChangesGuard();
    return () => {
      unsavedScopes.delete(id);
      syncUnsavedChangesGuard();
    };
  }, [dirty]);
}

export function confirmDiscardChanges(message = "Discard your unsaved changes?"): Promise<boolean> {
  if (telegramReady && webApp?.showConfirm !== undefined) {
    return new Promise((resolve) => {
      try {
        webApp?.showConfirm?.(message, resolve);
      } catch {
        resolve(window.confirm(message));
      }
    });
  }
  return Promise.resolve(window.confirm(message));
}

export function navigateWithUnsavedGuard(action: () => void): void {
  if (unsavedScopes.size === 0) {
    action();
    return;
  }
  void confirmDiscardChanges().then((confirmed) => {
    if (confirmed) action();
  });
}
