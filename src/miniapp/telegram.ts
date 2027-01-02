/**
 * Telegram around the Mini App: its SDK, its back button, its question before
 * the app closes with something unsaved, and its dialogs, buzzes and colors.
 */
import { useEffect, useRef } from "react";

/** What its SDK always has; what a client is too old for does nothing, unless told otherwise. */
interface TelegramWebApp {
  readonly initData: string;
  readonly colorScheme: "light" | "dark";
  readonly BackButton: {
    show(): void;
    hide(): void;
    onClick(listener: () => void): void;
  };
  readonly HapticFeedback: {
    notificationOccurred(type: "error" | "success" | "warning"): void;
  };
  ready(): void;
  expand(): void;
  isVersionAtLeast(version: string): boolean;
  /** Bot API 9.6+; an older client throws. */
  requestChat?(request: string, callback: (sent: boolean) => void): void;
  /** Older clients throw on a color they cannot set. */
  setHeaderColor(color: string): void;
  setBackgroundColor(color: string): void;
  setBottomBarColor(color: string): void;
  enableClosingConfirmation(): void;
  disableClosingConfirmation(): void;
  /** Bot API 6.2+; an older client throws. */
  showConfirm(message: string, callback: (confirmed: boolean) => void): void;
  onEvent(event: "themeChanged", listener: () => void): void;
}

declare global {
  interface Window {
    readonly Telegram?: { readonly WebApp: TelegramWebApp };
  }
}

// Whoever imports this waits for the SDK, which only Telegram's own launch of the page needs.
const launch = new URLSearchParams(window.location.hash.slice(1));
if (launch.has("tgWebAppData") && !launch.has("login")) {
  await new Promise<void>((resolve) => {
    const script = document.createElement("script");
    script.src = "https://telegram.org/js/telegram-web-app.js";
    script.onload = () => resolve();
    script.onerror = () => resolve();
    document.head.append(script);
  });
}
const sdk = window.Telegram?.WebApp;
/** Telegram, when it opened the page and says for whom; undefined in a browser. */
export const webApp = sdk?.initData ? sdk : undefined;

/** Whether Telegram can show its user their own people and groups to choose from. */
export const canAskInTelegram = webApp?.requestChat !== undefined && webApp.isVersionAtLeast("9.6");

/** Open the window the bot prepared as `request`. Not to be waited for: some clients never answer. */
export function askInTelegram(request: string, onChosen: () => void): void {
  webApp?.requestChat?.(request, (isChosen) => {
    if (isChosen) onChosen();
  });
}

/** Paints Telegram's own header and bars in the app's background, which the stylesheet owns. */
export function paintTelegramChrome(color: string): void {
  for (const paint of ["setHeaderColor", "setBackgroundColor", "setBottomBarColor"] as const) {
    try {
      webApp?.[paint](color);
    } catch {
      // An older client refuses a color it cannot set; its own stays.
    }
  }
}

export function notifyHaptic(type: "error" | "success" | "warning"): void {
  webApp?.HapticFeedback.notificationOccurred(type);
}

/** What closes each layer that can be closed. Layers mount in stacking order, so the last one is the topmost. */
const layers: { readonly current: (() => void) | undefined }[] = [];
webApp?.BackButton.onClick(() => layers.at(-1)?.current?.());

function showBackButton(): void {
  if (layers.length > 0) webApp?.BackButton.show();
  else webApp?.BackButton.hide();
}

/**
 * A layer of the app, which the back button closes while it is the topmost;
 * without `close` it stays. The function returned does the same for other keys.
 */
export function useLayer(close: (() => void) | undefined): () => void {
  const layer = useRef(close);
  layer.current = close;
  const closes = close !== undefined;
  useEffect(() => {
    if (!closes) return;
    layers.push(layer);
    showBackButton();
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      showBackButton();
    };
  }, [closes]);
  return () => {
    if (layers.at(-1) === layer) layer.current?.();
  };
}

/** How many layers hold something unsaved. */
let unsaved = 0;

/** Whether closing the page, in a browser or in Telegram, asks first. */
function guardClosing(isGuarded: boolean): void {
  if (isGuarded) {
    window.addEventListener("beforeunload", askBeforeUnload);
    webApp?.enableClosingConfirmation();
  } else {
    window.removeEventListener("beforeunload", askBeforeUnload);
    webApp?.disableClosingConfirmation();
  }
}

function askBeforeUnload(event: BeforeUnloadEvent): void {
  event.preventDefault();
  event.returnValue = "";
}

export function useUnsavedChanges(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return;
    unsaved += 1;
    if (unsaved === 1) guardClosing(true);
    return () => {
      unsaved -= 1;
      if (unsaved === 0) guardClosing(false);
    };
  }, [dirty]);
}

/** Does what loses a draft: at once when nothing is written in it, and otherwise when its writer agrees. */
export async function discardDraft(
  dirty: boolean,
  discard: () => void,
  question = "Discard your unsaved changes?",
): Promise<void> {
  if (!dirty || (await agreed(question))) discard();
}

async function agreed(question: string): Promise<boolean> {
  try {
    if (webApp !== undefined) {
      return await new Promise((resolve) => webApp.showConfirm(question, resolve));
    }
  } catch {
    // An older client has no dialog of its own; the browser in it has.
  }
  return window.confirm(question);
}

export function isAnythingUnsaved(): boolean {
  return unsaved > 0;
}

export function navigateWithUnsavedGuard(action: () => void): void {
  void discardDraft(isAnythingUnsaved(), action);
}
