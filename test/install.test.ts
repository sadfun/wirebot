import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const installer = join(import.meta.dir, "..", "install.sh");
/** A run starts some hundred processes: seconds, where the computer is busy. */
setDefaultTimeout(60_000);

/** The commands the installer runs, as on a server with Docker and a domain, where nothing listens yet. */
const commands = {
  id: "echo 0",
  uname: "case $1 in -m) echo x86_64 ;; *) echo Linux ;; esac",
  docker: `case "$*" in
    *healthz*) echo '{"ok":true,"busy":false}' ;;
    *config*--images) echo example.com/wirebot:1 ;;
  esac`,
  // What it asks for is in a configuration on its input; the status comes on a line after the reply.
  curl: `case "$*" in *127.0.0.1*) exit 7 ;; *icanhazip*) echo 203.0.113.7; exit ;; *-K*) ;; *) exit 22 ;; esac
  case $(cat) in
    *api.telegram.org/bot1:good/getMe*) echo '{"ok":true,"result":{"id":1,"username":"wire_bot"}}' ;;
    *api.telegram.org/bot1:good/getUpdates*) echo '{"ok":true,"result":[{"update_id":8,"message":{"message_id":7,"from":{"id":42,"is_bot":false,"first_name":"Ann"},"chat":{"id":42,"type":"private"},"reply_to_message":{"from":{"id":9,"is_bot":true}}}}]}' ;;
    *slack.com/api/auth.test*) echo '{"ok":true,"team":"Team","bot_id":"B1"}' ;;
    *slack.com/api/users.info?user=UBOT*) echo '{"ok": true, "user": {"is_bot": true}}' ;;
    *slack.com/api/*) echo '{"ok":true}' ;;
    *discord.com/*) echo '{"id":"5","name":"Wire","flags":8953856,"bot":{"flags":0}}' ;;
    *) printf '{"ok":false}\\n401'; exit ;;
  esac
  printf 200`,
  getent: "echo 203.0.113.7",
  sleep: "",
};
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});

/** A server with that `.env` of an earlier Wirebot; `install` says how the installer ended, and what it said. */
function server(env = "") {
  const folder = mkdtempSync(join(tmpdir(), "wirebot-install-test-"));
  folders.push(folder);
  const bin = join(folder, "bin");
  const home = join(folder, "wirebot-tested");
  for (const path of [bin, home]) mkdirSync(path);
  for (const [name, script] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const path = (name: string): string => join(home, name);
  if (env !== "") writeFileSync(path(".env"), env);
  return {
    path,
    file: (name: string): string => readFileSync(path(name), "utf8"),
    install: async (flags: readonly string[], ...answers: string[]): Promise<string> => {
      let said = "";
      const { exited } = Bun.spawn(["sh", installer, "--no-auto-update", "--dir", home, ...flags], {
        env: { PATH: `${bin}:${process.env.PATH}` },
        terminal: {
          data: (terminal, data) => {
            said += new TextDecoder().decode(data);
            if (/\n {2}\? .* $/u.test(said)) terminal.write(`${answers.shift()}\n`);
          },
        },
      });
      return `${await exited} ${said.replaceAll("\r", "")}`;
    },
  };
}

test("the installer connects the messengers it is given, and keeps what it finds when run again", async () => {
  const { install, file, path } = server();
  const given = [
    ...["--telegram-token", "1:good", "--telegram-owner-id=42"],
    ...["--slack-bot-token=xoxb-1", "--slack-app-token=xapp-1", "--slack-owner-id=U0A"],
    ...["--discord-token=d", "--discord-owner-id=12345678901234567"],
    ...["--image=example.com/wirebot:1", "--public-url=Bot.Example.com/x", "--caddy"],
  ];
  const first = await install(["--yes", ...given]);
  expect(first).toStartWith("0 ");
  expect(first).toContain("Connected to @wire_bot");
  expect(first).not.toContain("Message Content Intent is off");
  const env = file(".env");
  for (const line of ["TELEGRAM_OWNER_ID=42", "PUBLIC_URL=https://bot.example.com"])
    expect(env).toContain(`${line}\n`);
  const compose = file("docker-compose.yml");
  for (const line of ["name: wirebot-tested", "image: example.com/wirebot:1", "caddy:"])
    expect(compose).toContain(`${line}\n`);
  expect(compose).toContain('"127.0.0.1:8787:8787"');

  // One that ends half-way leaves what runs as it is.
  expect(await install(["--yes", "--telegram-token=1:bad"])).toStartWith("1 ");
  expect([file(".env"), file("docker-compose.yml")]).toEqual([env, compose]);

  writeFileSync(
    path("docker-compose.yml"),
    compose.replace("127.0.0.1:8787:8787", "0.0.0.0:8800:8787/tcp"),
  );
  expect(await install(["--yes", "--slack-owner-id=U0B"])).toStartWith("0 ");
  expect(file(".env")).toBe(env.replaceAll("=U0A\n", "=U0B\n"));
  expect(file("docker-compose.yml")).toBe(compose.replace(":8787:", ":8800:"));
});

test("the installer asks until it has what works, and learns who the owner is from Telegram", async () => {
  const { install, file } = server();
  const telegram = ["1", "1:bad", "1:good", "y"];
  const said = await install([], "9", ...telegram, "", "no domain", "");
  expect(said).toStartWith("0 ");
  for (const text of [
    "Type 1, 2 or 3.",
    "Telegram rejected this token.",
    "We found Ann (ID 42).",
    "is not a domain name",
  ])
    expect(said).toContain(text);
  expect(file(".env")).toContain("TELEGRAM_BOT_TOKEN=1:good\nTELEGRAM_OWNER_ID=42\n");
  expect(file("docker-compose.yml")).not.toContain("caddy");
});

test("the installer leaves the lists of an .env of 0.6 to Wirebot, and a former owner nothing", async () => {
  const lists = 'SLACK_ALLOWED_USER_IDS="U0A, u0b"\nSLACK_ADMIN_USER_IDS=U0C,U0B\n';
  const { install, file } = server(
    `# mine\nTELEGRAM_BOT_TOKEN=1:good\nTELEGRAM_ALLOWED_USER_IDS=42\nSLACK_BOT_TOKEN=xoxb-1\nSLACK_APP_TOKEN=xapp-1\n${lists}`,
  );
  const lines = (): string[] => file(".env").trim().split("\n").sort();
  const before = lines();
  expect(await install(["--yes"])).toStartWith("0 ");
  expect(lines()).toEqual(before);
  expect(await install(["--yes", "--telegram-owner-id=42"])).toStartWith("0 ");
  expect(lines()).toEqual([...before, "TELEGRAM_OWNER_ID=42"].sort());
  expect(await install(["--yes", "--telegram-owner-id=43"])).toStartWith("0 ");
  expect(lines()).toEqual(
    [...before, "TELEGRAM_OWNER_ID=42"].map((line) => line.replace("=42", "=43")).sort(),
  );
});

test("the installer asks who owns a Slack that is open to everyone", async () => {
  const { install } = server(
    "SLACK_BOT_TOKEN=xoxb-1\nSLACK_APP_TOKEN=xapp-1\nSLACK_ALLOWED_USER_IDS=*\n",
  );
  const said = await install(["--yes"]);
  expect(said).toStartWith("1 ");
  expect(said).toContain("SLACK_OWNER_ID");
});

test("the installer says what is wrong with what it is given", async () => {
  const { install } = server();
  const wrong = async (...flags: string[]): Promise<string> => {
    const said = await install(["--yes", ...flags]);
    expect(said).toStartWith("1 ");
    return said;
  };
  expect(await wrong()).toContain("at least one messenger");
  expect(await wrong("--workspace=x")).toContain("Unknown option");
  const telegram = ["--telegram-token=1:good"];
  expect(await wrong(...telegram)).toContain("TELEGRAM_OWNER_ID");
  expect(await wrong(...telegram, "--telegram-owner-id=me")).toContain("number");
  expect(await wrong("--telegram-token=1:bad", "--telegram-owner-id=42")).toContain("BotFather");
  const slack = ["--slack-bot-token=xoxb-1", "--slack-app-token=xapp-1"];
  expect(await wrong(...slack, "--slack-owner-id=UBOT")).toContain("not a person");
});

test("the Slack app the installer links to is the one in docs/slack.md", async () => {
  const link = /^SLACK_MANIFEST_URL='(.+)'$/mu.exec(readFileSync(installer, "utf8"))?.[1] ?? "";
  const guide = await Bun.file(join(installer, "..", "docs", "slack.md")).text();
  const manifest = new URL(link).searchParams.get("manifest_json") ?? "";
  expect(JSON.parse(manifest)).toEqual(
    Bun.YAML.parse(/```yaml\n(.+?)```/su.exec(guide)?.[1] ?? ""),
  );
});
