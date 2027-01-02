/** The files people send in Telegram: where each is fetched, which a bot has to ask for first. */
import { isAbsolute } from "node:path";
import type { Api } from "grammy";
import type { Logger } from "../../shared/logger.js";
import { FileProblem, type IncomingFile, type SavedFiles, saveFiles } from "../incoming-files.js";
import { describeTelegramFile, type TelegramFileReference } from "./carried-files.js";
import { isTelegramCloud } from "./limits.js";

const cloudDownloadLimit = 20 * 1_024 * 1_024;

/** Where files are fetched from, and the directory each message's go under. */
export interface FileSource {
  readonly api: Api;
  readonly apiRoot: string;
  readonly botToken: string;
  readonly directory: string;
}

export async function receiveFiles(
  files: readonly TelegramFileReference[],
  source: FileSource,
  logger: Logger,
): Promise<SavedFiles> {
  return await saveFiles(
    files.map((file) => incoming(file, source)),
    { messenger: "Telegram", directory: source.directory, secret: source.botToken, logger },
  );
}

function incoming(file: TelegramFileReference, source: FileSource): IncomingFile {
  return {
    kind: file.kind,
    description: describeTelegramFile(file),
    name: file.suggestedName,
    locate: async () => {
      if (isTelegramCloud(source.apiRoot) && (file.size ?? 0) > cloudDownloadLimit) {
        throw new FileProblem(
          "it is larger than Telegram's 20 MB cloud Bot API download limit; a local Bot API server is required",
        );
      }
      const { file_path: path } = await source.api.getFile(file.fileId).catch((cause: unknown) => {
        throw new FileProblem(
          "Telegram could not download it; the cloud Bot API's 20 MB limit may apply",
          { cause },
        );
      });
      if (path === undefined) {
        throw new FileProblem("Telegram did not make the file downloadable");
      }
      // A local Bot API server has the file on this computer.
      return isAbsolute(path) ? path : telegramFileUrl(source, path);
    },
  };
}

/** Where a file is, by the path getFile gave. The bot's token is in it: it is for Wirebot alone. */
export function telegramFileUrl({ apiRoot, botToken }: FileSource, filePath: string): string {
  return `${apiRoot}/file/bot${botToken}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}
