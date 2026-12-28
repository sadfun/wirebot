/**
 * The agents Wirebot runs, and the few things ACP does not say about them:
 * which adapter package speaks ACP for the agent, where the agent keeps its
 * home (configuration, sign-in, skills, instructions), and the defaults it
 * should start with. Everything else (models, modes, commands, sign-in
 * methods) each agent reports over ACP. Adding an ACP agent is one entry here,
 * and so is a feature only one provider has, beside ACP.
 */
import { join } from "node:path";
import type { AcpAgent } from "../acp/agent.js";
import { atomicWriteFile, readFileIfExists } from "../shared/fs.js";
import { ChatGptVoiceTranscriber, type VoiceTranscriber } from "../transcription/service.js";
import { CurlImpersonateTransport } from "../transcription/transport.js";

/** Of a mode that lets a session do anything. */
export const fullAccess = 4;

export interface AgentProfile {
  /** Stable id, stored with every session the agent holds. */
  readonly id: string;
  /** How Wirebot names the agent to users. */
  readonly name: string;
  /** The npm package whose `bin` is the agent's ACP adapter; `agents/package.json` pins it. */
  readonly adapter: string;
  /** The environment variable that points the agent at its home, and the home's name in Wirebot's data. */
  readonly home: { readonly variable: string; readonly directory: string };
  /** Where, inside its home, the agent reads user skills. */
  readonly skills: string;
  /**
   * The values of the agent's `mode` option that work here, in the Wirebot
   * container or not, by how much they let a session do on its own: 0 changes
   * nothing, `fullAccess` does anything. A task may not be let do more than the session
   * that hands it over.
   */
  readonly modes: (container: boolean) => Readonly<Record<string, number>>;
  /** Adapter environment beyond the home; `undefined` removes an inherited variable. */
  readonly env?: (container: boolean) => Readonly<Record<string, string | undefined>>;
  /**
   * What the adapter reads beside ACP's own parameters when it opens a session
   * (`_meta`), also for one where nobody can be asked.
   */
  readonly sessionMeta?: (unattended: boolean) => Readonly<Record<string, unknown>>;
  /**
   * The agent's own check that stops a command in full access too, known by the
   * reason the agent gives. Nobody is asked about it there: `answer` goes to the
   * agent at once.
   */
  readonly ownCheck?: { readonly reason: RegExp; readonly answer: string };
  /** The adapter reads the account's quota only through an open session. */
  readonly quotaThroughSession?: boolean;
  /** Seed the agent's own configuration in a fresh home. */
  prepare?(home: string, container: boolean): Promise<void>;
  /** Transcribe voice messages through the agent's sign-in, for an agent whose provider can. */
  transcriber?(agent: AcpAgent, home: string): VoiceTranscriber;
}

const codex: AgentProfile = {
  id: "codex",
  name: "Codex",
  adapter: "@agentclientprotocol/codex-acp",
  home: { variable: "CODEX_HOME", directory: "codex-home" },
  skills: "skills",
  // All but full access need its command sandbox (bubblewrap), which Docker's
  // default seccomp and AppArmor profiles keep from starting: in the container
  // Codex would ask before every command instead.
  modes: (container) => ({
    ...(container ? {} : { "read-only": 0, "workspace-write": 2, agent: 3 }),
    "agent-full-access": fullAccess,
  }),
  env: (container) => ({
    // A browser sign-in cannot reach the user; the device code can.
    NO_BROWSER: "1",
    CODEX_CHECK_UPDATES: "false",
    // The adapter starts a session in Auto review whatever config.toml says, and
    // that mode's sandbox cannot start in the container either.
    ...(container ? { INITIAL_AGENT_MODE: "agent-full-access" } : {}),
  }),
  prepare: async (home, container) => {
    await ensureCodexConfig(join(home, "config.toml"), container);
  },
  // Codex's ChatGPT sign-in also pays for ChatGPT's own transcription.
  transcriber: (agent, home) =>
    new ChatGptVoiceTranscriber(agent, home, new CurlImpersonateTransport()),
};

const claude: AgentProfile = {
  id: "claude",
  name: "Claude",
  adapter: "@agentclientprotocol/claude-agent-acp",
  home: { variable: "CLAUDE_CONFIG_DIR", directory: "claude-home" },
  skills: "skills",
  // Claude Code itself holds a session to its mode, container or not.
  modes: () => ({ plan: 0, default: 1, acceptEdits: 2, auto: 3, bypassPermissions: fullAccess }),
  // No mode turns off its check of what `rm` deletes, and a request that comes of it
  // has no mark but these words. It guards the workspace and what is above it wherever
  // the shell stands, and any other folder only while the shell is inside.
  ownCheck: {
    reason: /\bdangerous (?:rm|rmdir|removals?)\b|\bruns rm and could not be checked\b/iu,
    answer:
      "Nobody refused this: Claude Code's own check against dangerous removals stopped the command, and nothing of it ran. The person is not asked about it. If the task does call for this removal, do it openly: first `cd` out of the folder in a call of its own, then delete it by its full path in the next, and the same check judges it again. If it is stopped again, leave it, finish the rest, and tell the person what you wanted to delete and why.",
  },
  // "Before the first session, there is no query to read through" (its quota-status.ts).
  quotaThroughSession: true,
  // Remote markers switch the adapter to an interactive `/login` that a pipe cannot drive.
  env: () => ({
    DISABLE_AUTOUPDATER: "1",
    NO_BROWSER: undefined,
    SSH_CONNECTION: undefined,
    SSH_CLIENT: undefined,
    SSH_TTY: undefined,
    CLAUDE_CODE_REMOTE: undefined,
  }),
  // Wirebot's own tools never ask, whatever the home's settings say: a scheduled
  // run has nobody to ask. With nobody to ask it does not get the tool for asking
  // either, and decides itself.
  sessionMeta: (unattended) => ({
    claudeCode: {
      options: {
        allowedTools: ["mcp__wirebot"],
        ...(unattended ? { disallowedTools: ["AskUserQuestion"] } : {}),
      },
    },
  }),
  prepare: async (home, container) => {
    await seedFile(join(home, "settings.json"), claudeSettings(container));
  },
};

export const agentProfiles: readonly AgentProfile[] = [codex, claude];

/**
 * Inside the Wirebot container the container boundary is the sandbox, and the
 * agent is expected to manage the whole machine, so its own command sandbox
 * and approvals are off. Elsewhere edits stay in the workspace.
 */
function claudeSettings(container: boolean): string {
  const settings = {
    permissions: { defaultMode: container ? "bypassPermissions" : "acceptEdits" },
  };
  return `${JSON.stringify(settings, null, 2)}\n`;
}

function codexConfig(container: boolean): string {
  return `# Managed by Wirebot. You can edit this file; Wirebot settings choose models and modes.
approval_policy = "on-request"
sandbox_mode = "${container ? "danger-full-access" : "workspace-write"}"
web_search = "live"
cli_auth_credentials_store = "file"
project_root_markers = []
`;
}

/** Keep Codex's credentials in its home and its project root at the workspace. */
async function ensureCodexConfig(path: string, container: boolean): Promise<void> {
  const contents = await readFileIfExists(path);
  if (contents === undefined) {
    await atomicWriteFile(path, codexConfig(container));
    return;
  }
  const hasCredentialStore = /^\s*cli_auth_credentials_store\s*=/mu.test(contents);
  // An array may span lines.
  const withoutRootMarkers = contents.replace(
    /^\s*project_root_markers\s*=\s*(?:\[[^\]]*\].*|.*)(?:\r?\n|$)/gmu,
    "",
  );
  const firstTable = withoutRootMarkers.search(/^\s*\[/mu);
  const root = firstTable < 0 ? withoutRootMarkers : withoutRootMarkers.slice(0, firstTable);
  const tables = firstTable < 0 ? "" : withoutRootMarkers.slice(firstTable);
  const credentialStore = hasCredentialStore ? "" : '\ncli_auth_credentials_store = "file"';
  const isolated = `${root.trimEnd()}${credentialStore}\nproject_root_markers = []\n${tables.length === 0 ? "" : `\n${tables.trimStart()}`}`;
  if (isolated !== contents) await atomicWriteFile(path, isolated);
}

async function seedFile(path: string, contents: string): Promise<void> {
  if ((await readFileIfExists(path)) === undefined) await atomicWriteFile(path, contents);
}
