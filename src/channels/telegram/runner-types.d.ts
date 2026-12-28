/** What `@grammyjs/runner` 2.0.3 imports from grammY by the name it had before its types 5. */
import type { BotFullInfo } from "grammy/types";

declare module "grammy/types" {
  export type UserFromGetMe = BotFullInfo;
}
