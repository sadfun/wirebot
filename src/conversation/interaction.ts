/**
 * The agent's questions to the user, asked in the chat: permission requests
 * with the agent's own options, and elicitations that a chat can answer (a
 * single choice, or a page to open). Nobody watching means no.
 */
import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationPropertySchema,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { known } from "../acp/known.js";
import type { ChoiceOption, MessageResponder } from "../core/channel.js";

const cancelled: RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
const declined: CreateElicitationResponse = { action: "decline" };

export async function answerPermission(
  responder: MessageResponder | undefined,
  request: RequestPermissionRequest,
  signal: AbortSignal,
): Promise<RequestPermissionResponse> {
  if (responder === undefined) {
    const reject = request.options.find((option) => option.kind === "reject_once");
    return reject === undefined ? cancelled : selected(reject.optionId);
  }
  const prompt = [request.title, request.description].filter(Boolean).join("\n\n");
  const options = request.options.map((option) => ({ id: option.optionId, label: option.name }));
  const answer = await responder.askChoice(prompt, options, signal);
  const option = options.find((candidate) => candidate.id === answer);
  return option === undefined ? cancelled : selected(option.id);
}

export async function answerElicitation(
  responder: MessageResponder | undefined,
  received: CreateElicitationRequest,
  signal: AbortSignal,
): Promise<CreateElicitationResponse> {
  if (responder === undefined) return declined;
  const request = known(received, "mode");
  if (request.mode === "url") {
    await responder.sendText(request.message, {
      button: { label: "Open", kind: "url", url: request.url },
    });
    return { action: "accept" };
  }
  if (request.mode !== "form") return declined;
  const fields = Object.entries(request.requestedSchema.properties);
  const [field] = fields;
  if (fields.length !== 1 || field === undefined) return declined;
  const [name, schema] = field;
  const options = choices(schema);
  if (options === undefined) return declined;
  const question = [request.message, schema.title, schema.description].filter(Boolean).join("\n\n");
  const answer = await responder.askChoice(question, options, signal);
  const option = options.find((candidate) => candidate.id === answer);
  if (option === undefined) return declined;
  return {
    action: "accept",
    content: { [name]: schema.type === "boolean" ? option.id === "yes" : option.id },
  };
}

/** The options of a field a chat can ask as one choice. */
function choices(property: ElicitationPropertySchema): readonly ChoiceOption[] | undefined {
  const schema = known(property, "type");
  if (schema.type === "boolean") {
    return [
      { id: "yes", label: "Yes" },
      { id: "no", label: "No" },
    ];
  }
  if (schema.type !== "string") return undefined;
  if (schema.oneOf != null && schema.oneOf.length > 0) {
    return schema.oneOf.map((option) => ({
      id: option.const,
      label: option.title,
      ...(option.description == null ? {} : { description: option.description }),
    }));
  }
  if (schema.enum != null && schema.enum.length > 0) {
    return schema.enum.map((value) => ({ id: value, label: value }));
  }
  return undefined;
}

function selected(optionId: string): RequestPermissionResponse {
  return { outcome: { outcome: "selected", optionId } };
}
