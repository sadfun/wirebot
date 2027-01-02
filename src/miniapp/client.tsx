/** Document startup: establish a session, then mount the app. */
import { createRoot } from "react-dom/client";
import { ApiError, call, signOut as endSession, signIn } from "./api.js";
import { SettingsApp, SignIn } from "./app.js";
import { paintTelegramChrome, webApp } from "./telegram.js";
import { Placeholder, Spinner } from "./ui.js";

const loginToken = new URLSearchParams(window.location.hash.slice(1)).get("login");
// Remove the secret before making a network request.
if (loginToken !== null)
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
const element = document.getElementById("root");
if (element === null) throw new Error("Wirebot root element is missing");
const root = createRoot(element);
element.className = `appRoot ${webApp ? "telegramApp" : "browserApp"}`;

// Light or dark follows Telegram's theme, or the system's; the colors are Wirebot's own.
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const applyAppearance = (): void => {
  const scheme = webApp?.colorScheme ?? (systemDark.matches ? "dark" : "light");
  const html = document.documentElement;
  html.dataset.appearance = scheme;
  if (webApp !== undefined) {
    paintTelegramChrome(getComputedStyle(html).getPropertyValue("--bg").trim());
  }
};
applyAppearance();

// Host listeners live for the document's lifetime, independently of React renders.
if (webApp !== undefined) {
  webApp.onEvent("themeChanged", applyAppearance);
  webApp.ready();
  webApp.expand();
} else {
  systemDark.addEventListener("change", applyAppearance);
}
if (webApp === undefined && window.visualViewport !== null) {
  const viewport = window.visualViewport;
  const resize = (): void => {
    element.style.setProperty("--browser-viewport-height", `${viewport.height}px`);
    element.style.setProperty("--browser-viewport-top", `${viewport.offsetTop}px`);
  };
  resize();
  viewport.addEventListener("resize", resize);
  viewport.addEventListener("scroll", resize);
}

const showApp = (provider: string): void => {
  element.classList.add("authenticatedApp");
  root.render(<SettingsApp provider={provider} onSignOut={signOut} />);
};
const showSignIn = (error?: string): void => {
  element.classList.remove("authenticatedApp");
  root.render(<SignIn error={error} />);
};

async function signOut(): Promise<void> {
  await endSession();
  showSignIn();
}

window.addEventListener("wirebot:session-expired", () => {
  showSignIn("Your session ended. Request a fresh sign-in link from the bot.");
});
// A sign-in link opened in an already-open tab can be a same-document navigation.
window.addEventListener("hashchange", () => {
  if (new URLSearchParams(window.location.hash.slice(1)).has("login")) window.location.reload();
});

if (webApp !== undefined) {
  showApp("telegram");
} else {
  root.render(
    <div className="loadingState loadingState-full">
      <Placeholder header="Opening Wirebot">
        <Spinner size="l" />
      </Placeholder>
    </div>,
  );
  try {
    if (loginToken !== null) await signIn(loginToken);
    showApp((await call("session")).provider);
  } catch (error) {
    const signedOut = loginToken === null && error instanceof ApiError && error.status === 401;
    showSignIn(signedOut ? undefined : error instanceof Error ? error.message : "Sign-in failed.");
  }
}
