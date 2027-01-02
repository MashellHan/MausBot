import { z } from "zod";
import {
  AVATAR_FOCUS_CENTER,
  AVATAR_PICTURE_MAX_BYTES,
  AVATAR_PICTURE_MAX_DATA_URL_LENGTH,
  AVATAR_ZOOM_MAX,
  AVATAR_ZOOM_MIN,
  BOT_AVATAR_CROPS,
  BOT_AVATAR_PICTURE_RE,
  BOT_AVATAR_URL_RE,
  MASCOT_FACE_COLORS,
  MASCOT_MATERIALS,
  avatarCropRadius,
  botAvatarProfile,
  botAvatarUrlFromStoredPath,
  clampAvatarFocus,
  clampAvatarZoom,
  isBoundedAvatarPictureDataUrl,
  isBotAvatarCrop,
  isBotAvatarUrl,
  isMascotFaceColor,
  mascotFaceInk,
  parseBotAvatarPicture,
  type BotAvatarCrop,
  type BotAvatarProfile,
  type BotAvatarProfileInput,
  type MascotFaceColor,
  type MascotMaterial,
} from "./bot-avatar-meta.ts";

export {
  AVATAR_FOCUS_CENTER,
  AVATAR_PICTURE_MAX_BYTES,
  AVATAR_PICTURE_MAX_DATA_URL_LENGTH,
  AVATAR_ZOOM_MAX,
  AVATAR_ZOOM_MIN,
  BOT_AVATAR_CROPS,
  BOT_AVATAR_PICTURE_RE,
  BOT_AVATAR_URL_RE,
  MASCOT_FACE_COLORS,
  MASCOT_MATERIALS,
  avatarCropRadius,
  botAvatarProfile,
  botAvatarUrlFromStoredPath,
  clampAvatarFocus,
  clampAvatarZoom,
  isBoundedAvatarPictureDataUrl,
  isBotAvatarCrop,
  isBotAvatarUrl,
  isMascotFaceColor,
  mascotFaceInk,
  parseBotAvatarPicture,
  type BotAvatarCrop,
  type BotAvatarProfile,
  type BotAvatarProfileInput,
  type MascotFaceColor,
  type MascotMaterial,
};

export const mascotFaceColorSchema = z.enum(MASCOT_FACE_COLORS);
export const mascotMaterialSchema = z.enum(MASCOT_MATERIALS);

/** A custom avatar body tint, stored as lowercase `#rrggbb`. */
export const mascotBodyColorSchema = z
  .string()
  .regex(/^#[0-9a-f]{6}$/i, "must be a #rrggbb hex colour")
  .transform((value) => value.toLowerCase());

export const botAvatarCropSchema = z.enum(BOT_AVATAR_CROPS);

/**
 * Custom avatars are deliberately limited to this app's attachment server.
 * Besides making persisted profiles portable across desktop/browser clients,
 * this prevents a bot profile from becoming an external tracking pixel or a
 * script-capable SVG.
 */
export const botAvatarUrlSchema = z
  .string()
  .regex(
    BOT_AVATAR_URL_RE,
    "must be a stored PNG, JPEG, GIF, or WebP attachment",
  );

/**
 * Display-only bounded raster data URL copied by the desktop shell from a bot's owning place.
 * Never accepted as a stored profile `avatarUrl`.
 */
export const botAvatarPictureSchema = z
  .string()
  .max(AVATAR_PICTURE_MAX_DATA_URL_LENGTH)
  .regex(
    BOT_AVATAR_PICTURE_RE,
    "must be a bounded PNG, JPEG, GIF, or WebP data URL",
  )
  .refine(isBoundedAvatarPictureDataUrl, "avatar picture exceeds size limit");
