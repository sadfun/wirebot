import { afterEach, describe, expect, test } from "bun:test";
import type { Known } from "../src/core/access.js";
import type { AccessView, MessengerAccess } from "../src/miniapp/access.js";
import { countOf, initials, inOrder, whoElse } from "../src/miniapp/access-words.js";
import {
  slack,
  startTestApp,
  type TestAppOptions,
  telegram,
  testPrincipal,
} from "./fixtures/web-app.js";

let app: Awaited<ReturnType<typeof startTestApp>>;
afterEach(async () => {
  await app?.close();
});

const anna: Known = { kind: "person", id: "U_ANNA", name: "Anna", detail: "@anna" };
const annabel: Known = { kind: "person", id: "U_BEL", name: "Annabel", detail: "@bel" };
const general: Known = { kind: "channel", id: "C_GENERAL", name: "#general" };
const acme: Known = { kind: "workspace", id: "T_ACME", name: "Acme" };
const known = [...slack.known, anna, annabel, general, acme];

/** The web app with its owner signed in, and what it answers them. */
async function open(options: TestAppOptions = { messengers: [{ ...slack, known }] }) {
  app = await startTestApp(options);
  const session = app.auth.exchange(app.auth.issue(testPrincipal));
  return async (path: string, method = "GET", body?: unknown) =>
    await fetch(new URL(path, app.url), {
      method,
      headers: {
        "X-Wirebot-Request": "1",
        "Content-Type": "application/json",
        Cookie: `__Host-wirebot_session=${session}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
}

async function messengerIn(response: Response): Promise<MessengerAccess> {
  expect(response.status).toBe(200);
  const [messenger] = ((await response.json()) as AccessView).messengers;
  if (messenger === undefined) throw new Error("No messenger");
  return messenger;
}

async function namesFound(
  ask: (path: string) => Promise<Response>,
  query: string,
): Promise<readonly string[]> {
  const response = await ask(`/api/access/search?messenger=slack&query=${query}`);
  return ((await response.json()) as { found: readonly Known[] }).found.map(({ name }) => name);
}

describe("Whom the owner lets in, over HTTP", () => {
  test("shows each messenger's owner and rules, as people know them", async () => {
    const letIn = [{ kind: "person", id: anna.id }] as const;
    const ask = await open({
      keeping: "none",
      messengers: [{ ...slack, known, letIn }, telegram],
    });
    app.access.letIn("slack", [general]);
    expect(await (await ask("/api/access")).json()).toEqual({
      keeping: "none",
      messengers: [
        {
          id: "slack",
          connected: true,
          owner: slack.known[0],
          kinds: slack.kinds,
          asks: [],
          rules: [
            { ...anna, fixed: true },
            { ...general, fixed: false },
          ],
        },
        {
          id: "telegram",
          connected: true,
          owner: telegram.known[0],
          kinds: telegram.kinds,
          asks: telegram.kinds,
          rules: [],
        },
      ],
    });
  });

  test("a messenger that is down shows its rules as they are remembered", async () => {
    const ask = await open({ messengers: [{ ...slack, isDown: true }] });
    app.access.letIn("slack", [anna]);
    const shown = await messengerIn(await ask("/api/access"));
    expect(shown.connected).toBe(false);
    expect(shown.owner?.name).toBe("U_OWNER");
    expect(shown.rules).toEqual([{ kind: "person", id: anna.id, name: "Anna", fixed: false }]);
    // Nobody found is another thing than nobody asked.
    const search = "/api/access/search?messenger=slack&query=new";
    expect((await ask(search)).status).toBe(422);
    const newcomer: Known = { kind: "person", id: "U_NEW", name: "Newcomer" };
    app.access.for("slack").met(newcomer);
    expect(await (await ask(search)).json()).toEqual({ found: [newcomer] });
  });

  test("finds people and places to let in, and leaves out the owner and those let in", async () => {
    const ask = await open();
    const found = async (query: string) => await namesFound(ask, query);
    expect(await found("")).toEqual(["Anna", "Annabel", "#general", "Acme"]);
    expect(await found("anna")).toEqual(["Anna", "Annabel"]);
    await ask("/api/access/rules", "POST", { messenger: "slack", kind: "person", id: anna.id });
    expect(await found("anna")).toEqual(["Annabel"]);
    // Somebody Slack does not list, whom the bot refused once.
    app.access.for("slack").met({ kind: "person", id: "U_NEW", name: "Newcomer" });
    expect(await found("")).toEqual(["Newcomer", "Annabel", "#general", "Acme"]);
  });

  test("puts those the words name before those who only have them in a name", async () => {
    const ask = await open();
    const found = async (query: string) => await namesFound(ask, query);
    const met = (id: string, name: string, detail: string): void =>
      app.access.for("slack").met({ kind: "person", id, name, detail });
    met("U_PAUL", "Paul", "@paul · Anna’s deputy");
    met("U_MARIA", "Maria Anna", "@maria");
    met("U_LEE", "Annabel Lee", "@lee");
    met("U_JO", "Joanna", "@jo");
    expect(await found("anna")).toEqual([
      "Maria Anna",
      "Anna",
      "Annabel Lee",
      "Annabel",
      "Joanna",
      "Paul",
    ]);
    expect(await found("@an")).toEqual(["Anna"]);
    expect((await found("")).slice(0, 4)).toEqual(["Joanna", "Annabel Lee", "Maria Anna", "Paul"]);
    // So many met that they fill the list.
    for (let index = 0; index < 25; index += 1) met(`U_${index}`, `Hanna ${index}`, `@h${index}`);
    expect((await found("anna")).slice(0, 4)).toEqual([
      "Maria Anna",
      "Anna",
      "Annabel Lee",
      "Annabel",
    ]);
  });

  test("lets in and takes back", async () => {
    const ask = await open();
    const rule = { messenger: "slack", kind: general.kind, id: general.id };
    const before = await messengerIn(await ask("/api/access/rules", "POST", rule));
    expect(before.rules).toEqual([{ ...general, fixed: false }]);
    expect(app.access.for("slack").has("channel", general.id)).toBe(true);
    const after = await messengerIn(await ask("/api/access/rules", "DELETE", rule));
    expect(after.rules).toEqual([]);
    expect(app.access.for("slack").has("channel", general.id)).toBe(false);
  });

  test("lets in before it asks the messenger for names, so that no later answer misses them", async () => {
    const delayMs = 500;
    const ask = await open({ messengers: [{ ...slack, known }], delayMs });
    const since = performance.now();
    const rule = { messenger: "slack", kind: general.kind, id: general.id };
    const letting = ask("/api/access/rules", "POST", rule);
    while (!app.access.for("slack").has("channel", general.id)) await Bun.sleep(5);
    expect(performance.now() - since).toBeLessThan(delayMs);
    expect((await messengerIn(await letting)).rules).toEqual([{ ...general, fixed: false }]);
  });

  test("the configuration's rules stay, whoever asks to take them back", async () => {
    const letIn = [{ kind: "person", id: anna.id }] as const;
    const ask = await open({ messengers: [{ ...slack, known, letIn }] });
    const rule = { messenger: "slack", kind: "person", id: anna.id };
    const after = await messengerIn(await ask("/api/access/rules", "DELETE", rule));
    expect(after.rules).toEqual([{ ...anna, fixed: true }]);
    expect(app.access.for("slack").has("person", anna.id)).toBe(true);
  });

  test("refuses what the messenger has not, and a messenger Wirebot is not in", async () => {
    const ask = await open();
    const add = async (rule: unknown) => (await ask("/api/access/rules", "POST", rule)).status;
    expect(await add({ messenger: "slack", kind: "server", id: "1" })).toBe(422);
    expect(await add({ messenger: "discord", kind: "person", id: "1" })).toBe(422);
    expect(await add({ messenger: "slack", kind: "everyone", id: "1" })).toBe(400);
    expect(await add({ messenger: "slack", kind: "person", id: " " })).toBe(400);
    expect(app.access.rules("slack")).toEqual([]);
  });

  test("has the messenger's own app ask, where it can", async () => {
    const ask = await open({ messengers: [slack, telegram] });
    const request = async (messenger: string) =>
      await ask("/api/access/ask", "POST", { messenger, kind: "person" });
    expect(await (await request("telegram")).json()).toEqual({ request: "prepared-request" });
    expect((await request("slack")).status).toBe(422);
  });
});

describe("What the page says of them", () => {
  const messenger = (rules: readonly Known[]): MessengerAccess => ({
    id: "slack",
    connected: true,
    owner: slack.known[0],
    kinds: slack.kinds,
    asks: [],
    rules: rules.map((rule) => ({ ...rule, fixed: false })),
  });

  test("who may write to the bot besides the owner, and how many", () => {
    expect(whoElse(messenger([]))).toBe("The bot answers its owner alone in Slack.");
    expect(whoElse({ ...messenger([]), owner: undefined })).toBe(
      "The bot answers nobody in Slack.",
    );
    expect(whoElse(messenger([anna]))).not.toContain("places");
    expect(whoElse(messenger([general]))).not.toContain("people");
    expect(countOf([messenger([]), messenger([])])).toBe("Only the owner");
    expect(countOf([messenger([anna, general]), messenger([annabel])])).toBe("2 people, 1 place");
  });

  test("a rule put back is where it was", () => {
    const order = (rules: readonly Known[]) => inOrder(rules, slack.kinds).map(({ id }) => id);
    expect(order([acme, annabel, general, anna])).toEqual(order([anna, general, annabel, acme]));
  });

  test("letters for those without a picture", () => {
    expect(initials("Anna Maria Petrova")).toBe("AM");
    expect(initials("борис")).toBe("Б");
    expect(initials("🦊 ~")).toBe("?");
  });
});
