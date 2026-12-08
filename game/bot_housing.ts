import { currentBotPosition, reachableFromHall, reachableTiles } from './bot_movement.js';
import { moveFamilyCoins } from './household_economy.js';
import { worldSize } from '../shared/protocol.js';
import { behaviorOf, showBotBubble } from './bot_behavior.js';
import { homeId, prepareShelterGarden, residentsOf, stockForHome } from './household_stock.js';
import { settings } from './settings.js';
import { addBotHistory, distance, tileIndex, tilePoint, type Bot, type World } from './world.js';

export function shelterDoor(world: World, shelter: number): number | undefined {
  if (world.tiles[shelter]?.building !== 'shelter') return undefined;
  return connectedBuildingEntrance(world, shelter);
}

export function connectedBuildingEntrance(world: World, building: number): number | undefined {
  return findBuildingEntrance(world, building, reachableFromHall(world));
}

function findBuildingEntrance(world: World, building: number, reachable?: Int16Array): number | undefined {
  const { x, y } = tilePoint(building);
  for (const [dx, dy] of [[0, 1], [-1, 0], [1, 0], [0, -1]]) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx < 0 || ny < 0 || nx >= worldSize || ny >= worldSize) continue;
    const candidate = tileIndex(nx, ny);
    const tile = world.tiles[candidate];
    if (!tile.building && tile.ground !== 'river' && (reachable === undefined || reachable[candidate] >= 0)) return candidate;
  }
}

export function homeDoor(world: World, bot: Bot): number {
  const home = bot.behavior?.home;
  return home === undefined ? world.hall : shelterDoor(world, home) ?? findBuildingEntrance(world, home) ?? home;
}

export function isVacantShelter(world: World, shelter: number, mover?: Bot): boolean {
  return shelterDoor(world, shelter) !== undefined && residentsOf(world, shelter).length === 0 &&
    !world.bots.some(bot => bot !== mover && (bot.action?.moveToHome === shelter ||
      (bot.behavior?.moveOutRequest?.shelter === shelter && bot.behavior.moveOutRequest.until > world.time)));
}

export function vacantShelter(world: World): number | undefined {
  const index = world.tiles.findIndex((tile, home) => tile.building === 'shelter' && isVacantShelter(world, home));
  return index < 0 ? undefined : index;
}

export function canPlaceBuilding(world: World, lot: number): boolean {
  if (lot === world.hall) return false;
  const before = reachableFromHall(world);
  const after = reachableFromHall(world, lot);
  if (findBuildingEntrance(world, lot, after) === undefined) return false;
  // Keep every usable entrance connected, even for homes that are currently vacant.
  for (const [building, tile] of world.tiles.entries()) {
    if (!tile.building || tile.building === 'hall') continue;
    const entrance = findBuildingEntrance(world, building, before);
    if (entrance !== undefined && after[entrance] < 0) return false;
  }
  for (const bot of world.bots) {
    const position = currentBotPosition(bot.position, bot.movement, world.time);
    const tile = tileIndex(position.x, position.y);
    // A bot working on the lot can step off it through the new building's entrance.
    if (tile !== lot && before[tile] >= 0 && after[tile] < 0) return false;
  }
  return true;
}

function isClearShelterLot(world: World, lot: number): boolean {
  const tile = world.tiles[lot];
  return tile?.ground === 'grass' && lot !== world.hall && !tile.building && !tile.field &&
    tile.tree === undefined && tile.berries === undefined;
}

export function canBuildShelterOn(world: World, lot: number): boolean {
  return isClearShelterLot(world, lot) && canPlaceBuilding(world, lot);
}

export function findShelterLot(world: World, builder: Bot, resident = builder): number | undefined {
  const startingLots = [[24, 25], [26, 28], [19, 27], [17, 30], [25, 32]].map(([x, y]) => tileIndex(x, y));
  const reserved = new Set(world.bots.flatMap(bot => bot.action?.name === 'build shelter' ? [bot.action.target] : []));
  const available = (lot: number) => !reserved.has(lot) && isClearShelterLot(world, lot);
  const origin = tilePoint(homeDoor(world, resident));
  const builderReach = reachableTiles(world, builder.position);
  const residentReach = resident === builder ? builderReach : reachableTiles(world, resident.position);
  const reachable = (lot: number) => {
    const entrance = findBuildingEntrance(world, lot, residentReach);
    return entrance !== undefined && builderReach[lot] >= 0 && residentReach[entrance] >= 0;
  };
  if (resident === builder) {
    const starterLot = startingLots.find(lot => available(lot) && reachable(lot) && canPlaceBuilding(world, lot));
    if (starterLot !== undefined) return starterLot;
  }
  const lots = world.tiles.flatMap((_, lot) => available(lot) && reachable(lot) ? [lot] : []);
  lots.sort((first, second) => distance(origin, tilePoint(first)) - distance(origin, tilePoint(second)) || first - second);
  return lots.find(lot => canPlaceBuilding(world, lot));
}

export function moveBotIntoShelter(world: World, bot: Bot, shelter: number): void {
  behaviorOf(bot).home = shelter;
  const place = tilePoint(shelter);
  addBotHistory(world, bot.id, 'Made a home in the shelter at (' + place.x + ', ' + place.y + ').');
  showBotBubble(bot, world.time, 'thought', 'We have a new place to call home.');
}

const familyStartingFood = 6;

export type FamilyHome = { shelter: number; contributions: { home: number; food: number }[] };

function existingShelterForFamily(world: World, first: Bot, second: Bot): FamilyHome | undefined {
  const homes = [...new Set([homeId(world, first), homeId(world, second)])];
  const options = homes.flatMap(shelter => {
    if (shelter === world.hall || shelterDoor(world, shelter) === undefined ||
        settings.shelterCapacity < 3 || residentsOf(world, shelter).some(bot => bot !== first && bot !== second)) return [];
    const extraFood = Math.max(0, familyStartingFood - stockForHome(world, shelter).food);
    const movingIn = [first, second].find(bot => homeId(world, bot) !== shelter);
    if (!movingIn) return extraFood === 0 ? [{ shelter, contributions: [], extraFood }] : [];
    const movingFrom = homeId(world, movingIn);
    const remaining = residentsOf(world, movingFrom).length - 1;
    if (stockForHome(world, movingFrom).food < extraFood + remaining) return [];
    const contributions = extraFood > 0 ? [{ home: movingFrom, food: extraFood }] : [];
    return [{ shelter, contributions, extraFood }];
  });
  options.sort((first, second) => first.extraFood - second.extraFood || first.shelter - second.shelter);
  const best = options[0];
  if (best) return { shelter: best.shelter, contributions: best.contributions };
}

export function homeForFamily(world: World, first: Bot, second: Bot): FamilyHome | undefined {
  const connected = reachableFromHall(world);
  for (const bot of [first, second]) {
    const position = currentBotPosition(bot.position, bot.movement, world.time);
    if (connected[tileIndex(position.x, position.y)] < 0) return;
  }
  const existing = existingShelterForFamily(world, first, second);
  if (existing) return existing;
  const firstHome = homeId(world, first);
  const secondHome = homeId(world, second);
  if (first.partnerId === second.id || second.partnerId === first.id) return undefined;
  const shelter = vacantShelter(world);
  if (shelter === undefined) return undefined;
  const contributions = firstHome === secondHome ? [{ home: firstHome, food: familyStartingFood }] :
    [{ home: firstHome, food: familyStartingFood / 2 }, { home: secondHome, food: familyStartingFood / 2 }];
  const canMove = contributions.every(({ home, food }) => {
    const remaining = residentsOf(world, home).filter(bot => bot !== first && bot !== second).length;
    return stockForHome(world, home).food >= food + remaining;
  });
  return canMove ? { shelter, contributions } : undefined;
}

export function establishFamilyHome(world: World, familyHome: FamilyHome, first: Bot, second: Bot): void {
  const pantry = stockForHome(world, familyHome.shelter);
  for (const { home, food } of familyHome.contributions) {
    stockForHome(world, home).food -= food;
    pantry.food += food;
  }
  moveFamilyCoins(world, familyHome.shelter, familyHome.contributions.map(entry => entry.home));
  prepareShelterGarden(world, familyHome.shelter);
  for (const [bot, partner] of [[first, second], [second, first]]) {
    bot.partnerId = partner.id;
    if (homeId(world, bot) !== familyHome.shelter) moveBotIntoShelter(world, bot, familyHome.shelter);
  }
}

export function isNearFoodStorage(world: World, bot: Bot, position: Bot['position']): boolean {
  return distance(position, tilePoint(homeDoor(world, bot))) <= 1;
}
