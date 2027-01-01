import { describe, expect, test } from "bun:test";
import {
  type AppPrincipal,
  BrowserAuth,
  loginLifetimeMs,
  sessionLifetimeMs,
} from "../src/miniapp/browser-auth.js";

function principal(provider = "discord", id = "123"): AppPrincipal {
  return {
    owner: { provider, resource: "user", id },
    conversation: { provider, resource: "conversation", id: `${provider}:dm` },
    deliveryTarget: { provider, resource: "destination", id: "dm" },
  };
}

describe("Browser credentials", () => {
  test("a link works once, and is no session itself", () => {
    const auth = new BrowserAuth(() => true);
    const link = auth.issue(principal());
    const session = auth.exchange(link);
    expect(() => auth.exchange(link)).toThrow("already used");
    expect(session).not.toBe(link);
    expect(auth.authenticate(session)).toEqual(principal());
    expect(() => auth.authenticate(link)).toThrow();
    expect(() => auth.exchange(session)).toThrow();
  });

  test("expires both links and sessions at their deadline", () => {
    let now = 0;
    const auth = new BrowserAuth(
      () => true,
      () => now,
    );
    const expired = auth.issue(principal());
    now = loginLifetimeMs;
    expect(() => auth.exchange(expired)).toThrow();
    const session = auth.exchange(auth.issue(principal()));
    now += sessionLifetimeMs - 1;
    expect(auth.authenticate(session)).toEqual(principal());
    now += 1;
    expect(() => auth.authenticate(session)).toThrow();
  });

  test("asks who the owner is at issuance, redemption, and on each request", () => {
    let isOwner = false;
    const auth = new BrowserAuth(() => isOwner);
    expect(() => auth.issue(principal())).toThrow("Only Wirebot's owner");
    isOwner = true;
    const link = auth.issue(principal());
    const session = auth.exchange(auth.issue(principal("slack")));
    isOwner = false;
    expect(() => auth.exchange(link)).toThrow("Only Wirebot's owner");
    expect(() => auth.authenticate(session)).toThrow("Only Wirebot's owner");
  });

  test("replaces only the unused link of whoever asks for one and preserves provider scope", () => {
    const auth = new BrowserAuth(() => true);
    const old = auth.issue(principal());
    const slack = auth.issue(principal("slack"));
    const fresh = auth.issue(principal());
    expect(() => auth.exchange(old)).toThrow();
    expect(auth.authenticate(auth.exchange(slack))).toEqual(principal("slack"));
    expect(auth.authenticate(auth.exchange(fresh))).toEqual(principal());
  });

  test("logout and process restarts revoke sessions", () => {
    const auth = new BrowserAuth(() => true);
    const session = auth.exchange(auth.issue(principal()));
    expect(() => new BrowserAuth(() => true).authenticate(session)).toThrow();
    auth.revoke(session);
    expect(() => auth.authenticate(session)).toThrow();
  });

  test("rejects malformed credentials and mixed provider scopes", () => {
    const auth = new BrowserAuth(() => true);
    for (const token of ["", "a".repeat(42), "!".repeat(43), "a".repeat(10000)]) {
      expect(() => auth.exchange(token)).toThrow();
    }
    expect(() =>
      auth.issue({ ...principal(), deliveryTarget: principal("slack").deliveryTarget }),
    ).toThrow();
  });
});
