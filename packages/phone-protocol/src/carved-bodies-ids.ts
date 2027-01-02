/** Lightweight festival body IDs without bundling the 88 kB SVG path catalog in `carved-bodies.ts`. */

/** Every Halloween body id, in the order the picker shows them. */
export const HALLOWEEN_BODY_IDS = ["pumpkin", "ghost", "witch", "bat", "cat", "skull", "monster", "mummy", "vampire", "spider"] as const;

export type HalloweenBodyId = (typeof HALLOWEEN_BODY_IDS)[number];

/** Every Diwali body id, in the order the picker shows them. */
export const DIWALI_BODY_IDS = ["rocket", "anaar", "chakri", "sparkler", "bomb", "laddu", "chakli", "jalebi", "katli", "karanji"] as const;

export type DiwaliBodyId = (typeof DIWALI_BODY_IDS)[number];

export const CARVED_BODY_IDS = [...HALLOWEEN_BODY_IDS, ...DIWALI_BODY_IDS] as const;

export type CarvedBodyId = (typeof CARVED_BODY_IDS)[number];

export const CARVED_BODY_NAMES: Record<CarvedBodyId, string> = {
  pumpkin: "Pumpkin",
  ghost: "Ghost",
  witch: "Witch",
  bat: "Bat",
  cat: "Cat",
  skull: "Skull",
  monster: "Monster",
  mummy: "Mummy",
  vampire: "Vampire",
  spider: "Spider",
  rocket: "Rocket",
  anaar: "Anaar",
  chakri: "Chakri",
  sparkler: "Sparkler",
  bomb: "Bomb",
  laddu: "Laddu",
  chakli: "Chakli",
  jalebi: "Jalebi",
  katli: "Kaju katli",
  karanji: "Karanji",
};
