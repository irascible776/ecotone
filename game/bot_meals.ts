import { gameDay } from './settings.js';
import type { World } from './world.js';

export function firstMealDelay(ordinal: number): number {
  const gameHour = 1 + (3 + (ordinal - 1) * 6) % 23;
  return gameHour * (gameDay / 24);
}

export function staggerSavedMeals(world: World): void {
  if (world.mealsStaggered) return;
  const mealsAtTime = new Map<number, number>();
  for (const event of world.events) {
    if (event.kind === 'meal') mealsAtTime.set(event.due, (mealsAtTime.get(event.due) ?? 0) + 1);
  }
  const nextSlot = new Map<number, number>();
  for (const event of world.events) {
    if (event.kind !== 'meal') continue;
    const originalDue = event.due;
    const count = mealsAtTime.get(originalDue) ?? 1;
    const slot = nextSlot.get(originalDue) ?? 0;
    nextSlot.set(originalDue, slot + 1);
    // Preserve the next existing meal and distribute the others without inserting extra meals.
    event.due += Math.floor(slot * gameDay / count);
  }
  world.events.sort((first, second) => first.due - second.due || first.sequence - second.sequence);
  world.mealsStaggered = true;
}
