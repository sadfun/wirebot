import { afterEach, describe, expect, test } from "bun:test";
import { type AppConfig, bridgeOnlyEnvironmentKeys, loadAppConfig } from "../src/config/env.js";
import { ownWorkspace } from "../src/core/access.js";
import { externalProcessEnvironment, trustedEnvironment } from "../src/shared/environment.js";

const telegramToken = "123456:TEST_BOT_TOKEN";
const telegram = { TELEGRAM_BOT_TOKEN: telegramToken };
const slack = { SLACK_BOT_TOKEN: "xoxb-test", SLACK_APP_TOKEN: "xapp-test" };
const discord = { DISCORD_BOT_TOKEN: "test-discord-bot-token" };
const ann = "111111111111111111";
const bob = "222222222222222222";

function access(messenger: "telegram" | "slack" | "discord", environment: NodeJS.ProcessEnv) {
  const config: AppConfig = loadAppConfig(environment);
  return config[messenger]?.access;
}

function people(...ids: string[]) {
  return ids.map((id) => ({ kind: "person", id }) as const);
}

describe("The owner's variable", () => {
  test("names the owner, who alone is let in", () => {
    const alone = (owner: string) => ({ owner, namesOwner: true, letIn: [] });
    expect(access("telegram", { ...telegram, TELEGRAM_OWNER_ID: "42" })).toEqual(alone("42"));
    expect(access("slack", { ...slack, SLACK_OWNER_ID: " u0123abc " })).toEqual(alone("U0123ABC"));
    expect(access("discord", { ...discord, DISCORD_OWNER_ID: ann })).toEqual(alone(ann));
  });

  test("and the lists may have a Telegram ID with zeros before it", () => {
    const padded = { TELEGRAM_OWNER_ID: "0042", TELEGRAM_ALLOWED_USER_IDS: "000123, 456" };
    expect(access("telegram", { ...telegram, ...padded })).toEqual({
      owner: "42",
      namesOwner: true,
      letIn: people("123", "456"),
    });
  });

  test("goes before the lists of older versions, which still let in", () => {
    const configured = access("discord", {
      ...discord,
      DISCORD_OWNER_ID: ann,
      DISCORD_ALLOWED_USER_IDS: `${bob}, ${ann}`,
      DISCORD_ADMIN_USER_IDS: bob,
    });
    expect(configured).toEqual({ owner: ann, namesOwner: true, letIn: people(bob, ann) });
  });

  test("must be an ID, and says what one looks like", () => {
    const wrong = [
      [{ ...telegram, TELEGRAM_OWNER_ID: "@anna" }, "A Telegram user ID is a number"],
      [{ ...telegram, TELEGRAM_OWNER_ID: "-100123" }, "A Telegram user ID is a number"],
      [{ ...telegram, TELEGRAM_OWNER_ID: "1,2" }, "A Telegram user ID is a number"],
      [{ ...telegram, TELEGRAM_OWNER_ID: "" }, "A Telegram user ID is a number"],
      [{ ...slack, SLACK_OWNER_ID: "anna" }, "A Slack member ID looks like"],
      [{ ...slack, SLACK_OWNER_ID: "*" }, "A Slack member ID looks like"],
      [{ ...discord, DISCORD_OWNER_ID: "anna#1234" }, "A Discord user ID is a number"],
    ] as const;
    for (const [environment, words] of wrong) {
      expect(() => loadAppConfig(environment)).toThrow(words);
    }
  });
});

describe("An older configuration, which names no owner", () => {
  test("has the first it lets in for the owner, and lets in the others", () => {
    expect(access("telegram", { ...telegram, TELEGRAM_ALLOWED_USER_IDS: "42, 43,42" })).toEqual({
      owner: "42",
      namesOwner: false,
      letIn: people("42", "43"),
    });
    expect(access("slack", { ...slack, SLACK_ALLOWED_USER_IDS: "u111,W222" })).toEqual({
      owner: "U111",
      namesOwner: false,
      letIn: people("U111", "W222"),
    });
  });

  test("has the first of its admins for the owner, if they were let in", () => {
    const owner = (admins: string) =>
      access("discord", {
        ...discord,
        DISCORD_ALLOWED_USER_IDS: `${ann},${bob}`,
        DISCORD_ADMIN_USER_IDS: admins,
      })?.owner;
    const stranger = "333333333333333333";
    expect(owner(bob)).toBe(bob);
    expect(owner(`${stranger},${bob}`)).toBe(bob);
    expect(owner(stranger)).toBeUndefined();
  });

  test("lets a whole Slack workspace in, and has an owner only if it has admins", () => {
    const everyone = { kind: "workspace", id: ownWorkspace } as const;
    const all = { ...slack, SLACK_ALLOWED_USER_IDS: " * " };
    expect(access("slack", all)).toEqual({
      owner: undefined,
      namesOwner: false,
      letIn: [everyone],
    });
    expect(access("slack", { ...all, SLACK_ADMIN_USER_IDS: "U111,U222" })).toEqual({
      owner: "U111",
      namesOwner: false,
      letIn: [everyone],
    });
    expect(access("slack", { ...all, SLACK_OWNER_ID: "U333" })).toEqual({
      owner: "U333",
      namesOwner: true,
      letIn: [everyone],
    });
  });

  test("is refused when a list has anything but IDs", () => {
    const wrong: readonly NodeJS.ProcessEnv[] = [
      { ...telegram, TELEGRAM_ALLOWED_USER_IDS: "42,anna" },
      { ...telegram, TELEGRAM_ALLOWED_USER_IDS: "*" },
      { ...slack, SLACK_ALLOWED_USER_IDS: "U111,*" },
      { ...slack, SLACK_ALLOWED_USER_IDS: "*", SLACK_ADMIN_USER_IDS: "anna" },
      { ...discord, DISCORD_ALLOWED_USER_IDS: "*" },
    ];
    for (const environment of wrong) expect(() => loadAppConfig(environment)).toThrow("ID");
  });
});

describe("A messenger", () => {
  test("is left out when nothing of it is set", () => {
    const { telegram: one, slack: two, discord: three } = loadAppConfig({});
    expect([one, two, three]).toEqual([undefined, undefined, undefined]);
  });

  test("that is set in part says what it needs", () => {
    const partly = [
      [telegram, "TELEGRAM_OWNER_ID"],
      [{ TELEGRAM_OWNER_ID: "42" }, "TELEGRAM_BOT_TOKEN"],
      [slack, "SLACK_OWNER_ID"],
      [{ ...slack, SLACK_ADMIN_USER_IDS: "U111" }, "SLACK_OWNER_ID"],
      [{ SLACK_BOT_TOKEN: "xoxb-test", SLACK_OWNER_ID: "U111" }, "SLACK_APP_TOKEN"],
      [discord, "DISCORD_OWNER_ID"],
      [{ DISCORD_ALLOWED_USER_IDS: ann }, "DISCORD_BOT_TOKEN"],
    ] as const;
    for (const [environment, missing] of partly) {
      expect(() => loadAppConfig(environment)).toThrow(missing);
    }
  });
});

describe("What Wirebot starts", () => {
  const before = { ...process.env };

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (before[key] === undefined) delete process.env[key];
    }
    Object.assign(process.env, before);
  });

  test("is told no token and nobody's ID", () => {
    const own = Object.fromEntries(
      ["TELEGRAM", "SLACK", "DISCORD"].flatMap((messenger) =>
        ["BOT_TOKEN", "APP_TOKEN", "OWNER_ID", "ALLOWED_USER_IDS", "ADMIN_USER_IDS"]
          .map((name) => `${messenger}_${name}`)
          // Of these there are none, and never were.
          .filter((key) => !/^(?:TELEGRAM|DISCORD)_APP|^TELEGRAM_ADMIN/u.test(key))
          .map((key) => [key, `secret of ${key}`]),
      ),
    );
    Object.assign(process.env, own, { PUBLIC_URL: "https://a.example", OTHER: "told" });
    const told = externalProcessEnvironment();
    for (const key of Object.keys(own)) expect(bridgeOnlyEnvironmentKeys.has(key)).toBe(true);
    expect(Object.values(told).filter((value) => value?.startsWith("secret of"))).toEqual([]);
    expect(told.PUBLIC_URL).toBeUndefined();
    expect(told.OTHER).toBe("told");
  });

  test("for itself trusts the image's authorities and the owner's own, not the system's", () => {
    const none = "/wirebot/none";
    const image = "/wirebot/authorities";
    process.env.WIREBOT_CONTAINER = "1";
    // As docker/start leaves them when the owner names none of their own, one, or an empty one.
    for (const [file, folder, trusted] of [
      [none, none, [none, image]],
      [none, "/data/ca", [none, `/data/ca:${image}`]],
      ["/data/ca.pem", none, ["/data/ca.pem", image]],
      ["", "", [none, image]],
    ] as const) {
      Object.assign(process.env, { SSL_CERT_FILE: file, SSL_CERT_DIR: folder });
      const { SSL_CERT_FILE, SSL_CERT_DIR } = trustedEnvironment();
      expect([SSL_CERT_FILE, SSL_CERT_DIR]).toEqual([...trusted]);
    }
  });
});
