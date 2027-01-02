/** What each messenger's connector is given besides its own configuration. */
import type { AgentSettings } from "../agents/settings.js";
import type { Access } from "../core/access.js";
import type { Logger } from "../shared/logger.js";
import type { Journal } from "./journal.js";

export interface ChannelParts {
  readonly access: Access;
  /** Where the files people send are kept. */
  readonly attachmentDirectory: string;
  readonly journal: Journal;
  readonly logger: Logger;
  /** For a connector that shows the settings in the chat; undefined where the web app does. */
  readonly chatSettings: AgentSettings | undefined;
}
