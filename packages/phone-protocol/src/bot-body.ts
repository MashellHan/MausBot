/** Every body a bot can wear: the gradient catalog plus the festival bodies. */

import { z } from "zod";
import {
  BOT_BODY_IDS,
  FESTIVALS,
  FESTIVAL_IDS,
  botBodyId,
  isCarvedBody,
  isFestival,
  type BotBodyId,
  type CostumeColor,
  type FestivalId,
} from "./bot-body-meta.ts";

export {
  BOT_BODY_IDS,
  FESTIVALS,
  FESTIVAL_IDS,
  botBodyId,
  isCarvedBody,
  isFestival,
  type BotBodyId,
  type CostumeColor,
  type FestivalId,
};

export const botBodySchema = z.enum(BOT_BODY_IDS);
