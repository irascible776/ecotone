import type { Tile } from "../shared/protocol.js";

export type Field = NonNullable<Tile["field"]>;
export const productiveFertility = 43;
export const compostFertilityBoost = 6;

export function currentFertility(field: Field, time: number): number {
  if (field.fallowSince === undefined) return field.fertility;
  const fallowMinutes = Math.max(0, Math.floor((time - field.fallowSince) / 60_000));
  return Math.min(100, field.fertility + fallowMinutes);
}
