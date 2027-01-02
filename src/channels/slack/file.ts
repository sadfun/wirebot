/** The files of a Slack message, fetched with the bot's token for the agent. */
import { errorMessage } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import { FileProblem, type IncomingFile, type SavedFiles, saveFiles } from "../incoming-files.js";
import type { SlackApi } from "./api.js";
import { describeSlackFile, slackAttachmentKind } from "./content.js";
import type { SlackFile } from "./message.js";

const sizeLimit = 100 * 1_024 * 1_024;

interface FileSource {
  readonly api: Pick<SlackApi, "fileInfo">;
  readonly botToken: string;
  /** Each message's files go into a directory of their own in it. */
  readonly directory: string;
  readonly logger: Logger;
}

export async function receiveFiles(
  listed: readonly SlackFile[],
  { api, botToken, directory, logger }: FileSource,
): Promise<SavedFiles> {
  // A file that came from another workspace arrives as an id to ask about.
  const files = await Promise.all(
    listed.map(async (file) => {
      if (file.file_access !== "check_file_info") return file;
      return await api.fileInfo(file.id).catch((error: unknown) => {
        logger.warn("Could not ask Slack about a file", { error: errorMessage(error) });
        return file;
      });
    }),
  );
  const linked = files.filter((file) => file.is_external === true);
  const { attachments, notes } = await saveFiles(
    files.filter((file) => file.is_external !== true).map((file) => incoming(file, botToken)),
    { messenger: "Slack", directory, limit: sizeLimit, secret: botToken, logger },
  );
  return { attachments, notes: [...linked.map(linkedFile), ...notes] };
}

const services: Readonly<Record<string, string>> = {
  gdrive: "Google Drive",
  dropbox: "Dropbox",
  onedrive: "OneDrive",
  box: "Box",
};

/** A file another service keeps: its address is not Slack's, so the bot's token never goes there. */
function linkedFile(file: SlackFile): string {
  const service = services[file.external_type ?? ""];
  const what = service === undefined ? "Linked file" : `${service} file`;
  return `[${what} "${file.title ?? file.name ?? "untitled"}": ${file.url_private ?? "no address"}]`;
}

function incoming(file: SlackFile, botToken: string): IncomingFile {
  return {
    kind: slackAttachmentKind(file),
    description: describeSlackFile(file),
    name: file.name ?? file.title ?? "",
    size: file.size,
    locate: async () => {
      const url = file.url_private_download ?? file.url_private;
      if (url === undefined) throw new FileProblem("Slack did not make the file downloadable");
      // The bot token travels in the Authorization header, so only send it to
      // Slack's own file hosts.
      if (!isSlackFileHost(url)) throw new FileProblem("its download URL does not point at Slack");
      return url;
    },
    request: { headers: { authorization: `Bearer ${botToken}` } },
    // Without the files:read scope Slack redirects to an HTML sign-in page
    // instead of failing the request.
    check: ({ headers }) => {
      const isPage = headers.get("content-type")?.toLowerCase().includes("text/html") === true;
      if (isPage && !isHtml(file)) {
        throw new FileProblem(
          "Slack denied the download; check that the app has the files:read scope",
        );
      }
    },
  };
}

function isHtml(file: SlackFile): boolean {
  return (
    file.filetype === "html" ||
    file.mimetype?.toLowerCase().includes("html") === true ||
    /\.x?html?$/iu.test(file.name ?? "")
  );
}

function isSlackFileHost(url: string): boolean {
  try {
    const parsed = new URL(url);
    // The bot token rides in the Authorization header; never send it over
    // plaintext, even to a Slack hostname.
    if (parsed.protocol !== "https:") return false;
    const hostname = parsed.hostname;
    return (
      hostname === "slack.com" ||
      hostname.endsWith(".slack.com") ||
      hostname.endsWith(".slack-edge.com") ||
      hostname.endsWith(".slack-files.com")
    );
  } catch {
    return false;
  }
}
