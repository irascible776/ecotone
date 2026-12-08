import type { Bot, World } from "./world.js";

function parentIds(bot: Bot): string[] {
  return bot.birth?.parents.map(parent => parent.id) ?? [];
}

export function rememberKnownGrandparents(world: World): void {
  const botsById = new Map(world.bots.map(bot => [bot.id, bot]));
  for (const bot of world.bots) {
    const known = new Set(bot.grandparentIds);
    for (const id of parentIds(bot)) {
      const parent = botsById.get(id);
      if (parent) for (const grandparentId of parentIds(parent)) known.add(grandparentId);
    }
    if (known.size > 0) bot.grandparentIds = [...known];
  }
}

export function areCloseRelatives(first: Bot, second: Bot): boolean {
  const firstParents = parentIds(first);
  const secondParents = parentIds(second);
  const firstGrandparents = first.grandparentIds ?? [];
  const secondGrandparents = second.grandparentIds ?? [];
  return firstParents.includes(second.id) || secondParents.includes(first.id) ||
    firstGrandparents.includes(second.id) || secondGrandparents.includes(first.id) ||
    firstParents.some(id => secondParents.includes(id) || secondGrandparents.includes(id)) ||
    secondParents.some(id => firstGrandparents.includes(id));
}
