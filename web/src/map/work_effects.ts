import type { Graphics } from "pixi.js";
import { tileSize, type BotWorkEffect } from "../../../shared/protocol.js";

const visualByWork: Record<BotWorkEffect["kind"], { color: number; shadow: number; spread: number; lift: number }> = {
  compost: { color: 0xc9eb83, shadow: 0x6c492b, spread: 14, lift: 4 },
  berries: { color: 0xffb0b8, shadow: 0xb83358, spread: 6, lift: 15 },
  harvest: { color: 0xffe193, shadow: 0xce8527, spread: 9, lift: 12 },
  fish: { color: 0xb5f1ff, shadow: 0x4485c6, spread: 9, lift: 15 },
  wood: { color: 0xffd2a1, shadow: 0x9a502e, spread: 16, lift: 9 },
};
const animationMs = 1_350;

export function drawWorkEffect(graphics: Graphics, work: BotWorkEffect, time: number, reducedMotion: boolean): void {
  const progress = (time - work.at) / animationMs;
  if (progress >= 1) return;
  const x = (work.target.x + 0.5) * tileSize;
  const y = (work.target.y + 0.7) * tileSize;
  const { color, shadow, spread, lift } = visualByWork[work.kind];
  const travel = reducedMotion ? 0.5 : Math.sqrt(progress);
  const alpha = 1 - progress;

  const radius = 4 + travel * 9;
  graphics.ellipse(x, y, radius, radius * 0.48).stroke({ color, width: 1.6, alpha });
  for (let index = 0; index < 6; index++) {
    const angle = index * Math.PI / 3;
    const pixelX = Math.round(x + Math.cos(angle) * (5 + travel * spread));
    const pixelY = Math.round(y + Math.sin(angle) * 5 - travel * (lift + index % 3 * 3));
    graphics.rect(pixelX, pixelY, 3, 3).fill({ color: index % 2 ? color : shadow, alpha });
  }
}
