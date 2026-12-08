import { type Stock } from '../shared/protocol.js';
import { distance, tilePoint, type Bot, type World } from './world.js';

export function homeId(world: World, bot: Bot): number {
  return bot.behavior?.home ?? world.hall;
}

export function residentsOf(world: World, home: number): Bot[] {
  return world.bots.filter(bot => homeId(world, bot) === home);
}

export function stockForHome(world: World, home: number): Stock {
  if (home === world.hall) return world.stock;
  return (world.households ??= {})[home] ??= { food: 0, wood: 0, compost: 0 };
}

export function botPantry(world: World, bot: Bot): Stock {
  return stockForHome(world, homeId(world, bot));
}

export function foodTarget(world: World, bot: Bot, days: number): number {
  return Math.max(1, residentsOf(world, homeId(world, bot)).length) * days;
}

export function canWorkField(world: World, bot: Bot, tile: number): boolean {
  const field = world.tiles[tile]?.field;
  return Boolean(field && (field.home ?? world.hall) === homeId(world, bot));
}

export function prepareShelterGarden(world: World, home: number): void {
  if (world.tiles.some(tile => tile.field?.home === home)) return;
  const origin = tilePoint(home);
  const choices = world.tiles.flatMap((tile, index) => {
    if (tile.ground !== 'grass' || tile.building || tile.field || tile.berries !== undefined || tile.tree !== undefined) return [];
    const steps = distance(origin, tilePoint(index));
    return steps <= 4 && index !== world.hall ? [{ index, steps }] : [];
  });
  choices.sort((a, b) => a.steps - b.steps || a.index - b.index);
  for (const { index } of choices.slice(0, 2)) world.tiles[index].field = { fertility: 65, home };
}

export function migrateSharedSupplies(world: World): void {
  if (world.households !== undefined) return;
  world.households = {};
  const original = { ...world.stock };
  for (const [home, tile] of world.tiles.entries()) {
    if (tile.building !== 'shelter') continue;
    const residents = residentsOf(world, home).length;
    if (residents === 0) continue;
    const pantry = stockForHome(world, home);
    for (const resource of ['food', 'wood', 'compost'] as const) {
      const share = Math.floor(original[resource] * residents / world.bots.length);
      pantry[resource] = share;
      world.stock[resource] -= share;
    }
    prepareShelterGarden(world, home);
  }
}
