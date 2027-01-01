import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAppConfig } from "../src/config/env.js";

const root = join(import.meta.dir, "..");
const installer = join(root, "install.sh");

/** Run in the installer's shell, after all of it but its last line, which starts it. */
function inInstaller(command: string, ...args: readonly string[]): string {
  const functions = readFileSync(installer, "utf8").replace(/^main "\$@"\n$/mu, "");
  const { exitCode, stdout, stderr } = Bun.spawnSync([
    "sh",
    "-c",
    `${functions}\n${command}`,
    "sh",
    ...args,
  ]);
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(0);
  return stdout.toString();
}

test("the installer passes its own test", () => {
  const { exitCode, stderr } = Bun.spawnSync(["sh", installer, "--self-test"]);
  expect(stderr.toString()).toBe("");
  expect(exitCode).toBe(0);
});

test.each([
  ["U111", undefined],
  ["U222, u111", undefined],
  ["U111,U222", "U222,U111"],
  ["U111,U222", "U333, U222"],
  ["U111,U222", "U333"],
  ["*", "U333"],
  ["*", undefined],
])("the installer takes for the owner whom Wirebot does: %s, admins %s", (allowed, admins) => {
  const { slack } = loadAppConfig({
    SLACK_BOT_TOKEN: "xoxb-1",
    SLACK_APP_TOKEN: "xapp-1",
    SLACK_ALLOWED_USER_IDS: allowed,
    ...(admins === undefined ? {} : { SLACK_ADMIN_USER_IDS: admins }),
  });
  const owner = inInstaller('owner_of "$(ids "$1")" "$(ids "$2")"', allowed, admins ?? "");
  expect(owner).toBe(slack?.access.owner ?? "");
});

const release = "ghcr.io/sadfun/wirebot:latest";
const beta = "ghcr.io/sadfun/wirebot:0.7.0-beta4";

test.each([
  [release, "in a new folder", undefined, []],
  [beta, "where it is already", beta, []],
  [release, "where it is asked for", beta, ["--image", release]],
])("the installer runs %s %s", (expected, _, there, options) => {
  const folder = mkdtempSync(join(tmpdir(), "wirebot-install-"));
  try {
    const compose = join(folder, "docker-compose.yml");
    if (there !== undefined) {
      writeFileSync(compose, `services:\n  wirebot:\n    image: ${there}\n`);
    }
    inInstaller(
      'namesake() { :; }; free_port() { echo 8787; }; setup_ui; parse_args "$@"; prepare_dir',
      "--dir",
      folder,
      ...options,
    );
    expect(Bun.YAML.parse(readFileSync(compose, "utf8"))).toMatchObject({
      services: { wirebot: { image: expected } },
    });
  } finally {
    rmSync(folder, { recursive: true });
  }
});

const hasCompose = Bun.spawnSync(["sh", "-c", "docker compose version"]).exitCode === 0;

/** Runs the installer's first step where a docker-compose.yml written by hand names this image. */
function besideOwn(image: string, env: string, before = "") {
  const folder = mkdtempSync(join(tmpdir(), "wirebot-install-"));
  const compose = join(folder, "docker-compose.yml");
  const own = `services:\n  db:\n    image: postgres\n  wirebot:\n    image: ${image}\n    env_file: .env\n`;
  try {
    writeFileSync(compose, own);
    writeFileSync(join(folder, ".env"), env);
    const said = inInstaller(
      `namesake() { :; }; free_port() { echo 8787; }; setup_ui; DIR=$1; ${before}
      (prepare_dir) 2>&1 || echo "stopped"`,
      folder,
    );
    const after = readFileSync(compose, "utf8");
    return { said, after, untouched: after === own && readdirSync(folder).length === 2 };
  } finally {
    rmSync(folder, { recursive: true });
  }
}

test.skipIf(!hasCompose).each([
  ["$TAGGED", `TAGGED="${beta}" # mine`, ""],
  [`"\${TAGGED:-${release}}"`, `TAGGED=${beta}`, ""],
  [`\${TAGGED:-${beta}}`, "", ""],
  ["$TAGGED", `TAGGED=${release}`, `export TAGGED=${beta}`],
])("the installer keeps what %s stands for, with %p in .env, after %p", (image, env, before) => {
  expect(Bun.YAML.parse(besideOwn(image, env, before).after)).toMatchObject({
    services: { wirebot: { image: beta } },
  });
});

test.skipIf(!hasCompose).each(["$TAGGED", "ghcr.io/sadfun/wirebot:$TAG"])(
  "the installer asks for an image, and changes nothing, where %s has no value",
  (image) => {
    const { said, untouched } = besideOwn(image, "");
    expect(said).toContain(`names the image as ${image}`);
    expect(said).toContain("--image");
    expect(said).toEndWith("stopped\n");
    expect(untouched).toBe(true);
  },
);

test("the installer reads Telegram IDs as Wirebot does", () => {
  const allowed = " 000123, 0405,6";
  const { telegram } = loadAppConfig({
    TELEGRAM_BOT_TOKEN: "123456:0123456789abcdef",
    TELEGRAM_ALLOWED_USER_IDS: allowed,
  });
  expect(inInstaller('ids "$1"', allowed)).toBe("123,405,6");
  expect(telegram?.access.letIn.map(({ id }) => id)).toEqual(["123", "405", "6"]);
});

test("the installer's link makes the Slack app of the guide", () => {
  const link = inInstaller('printf %s "$SLACK_MANIFEST_URL"');
  const guide = readFileSync(join(root, "docs/slack.md"), "utf8");
  const manifest = /```yaml\n(.*?)```/su.exec(guide)?.[1] ?? "";
  expect(JSON.parse(new URL(link).searchParams.get("manifest_json") ?? "")).toEqual(
    Bun.YAML.parse(manifest),
  );
});
