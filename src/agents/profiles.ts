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

export interface AgentProfile {
  /** Stable id, stored with every session the agent holds. */
  readonly id: string;
  /** How Wirebot names the agent to users. */
  readonly name: string;
  /** The npm package whose `bin` is the agent's ACP adapter; `agents/package.json` pins it. */
  readonly adapter: string;
  /** The environment variable that points the agent at its home, and the home's name in Wirebot's data. */
  readonly home: { readonly variable: string; readonly directory: string };
  /** Where, inside its home, the agent reads user skills and personal instructions. */
  readonly skills: string;
  readonly instructions: string;
  /**
   * The value of the agent's `mode` option that keeps a session from changing
   * anything, where the agent can keep it so: in the Wirebot container or not.
   */
  readonly readOnlyMode: (container: boolean) => string | undefined;
  /** Adapter environment beyond the home; `undefined` removes an inherited variable. */
  readonly env?: (container: boolean) => Readonly<Record<string, string | undefined>>;
  /** What the adapter reads beside ACP's own parameters when it opens a session (`_meta`). */
  readonly sessionMeta?: Readonly<Record<string, unknown>>;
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
  instructions: "AGENTS.md",
  // Codex keeps a session from changing anything with its command sandbox
  // (bubblewrap), which Docker's default seccomp and AppArmor profiles keep from
  // starting: in the container it would ask before every command instead.
  readOnlyMode: (container) => (container ? undefined : "read-only"),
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
  instructions: "CLAUDE.md",
  // Claude Code itself keeps plan mode from changing anything, container or not.
  readOnlyMode: () => "plan",
  // "Before the first session, there is no query to read through" (its quota-status.ts).
  quotaThroughSession: true,
  env: () => ({
    DISABLE_AUTOUPDATER: "1",
    // Otherwise Claude Code asks the API only for its notes between tool calls, and a
    // reply shows nothing while Claude thinks, up to a minute at high effort. Summaries
    // of its reasoning stream from its first seconds and carry the notes too.
    CLAUDE_CODE_THINKING_DISPLAY: "summarized",
    // Remote markers switch the adapter to an interactive `/login` that a pipe cannot drive.
    NO_BROWSER: undefined,
    SSH_CONNECTION: undefined,
    SSH_CLIENT: undefined,
    SSH_TTY: undefined,
    CLAUDE_CODE_REMOTE: undefined,
  }),
  // Wirebot's own tools never ask, whatever the home's settings say: a scheduled
  // run has nobody to ask, and the owner lets them reach every chat.
  sessionMeta: { claudeCode: { options: { allowedTools: ["mcp__wirebot"] } } },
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
