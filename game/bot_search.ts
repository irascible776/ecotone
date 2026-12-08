import { worldSize, type Point } from '../shared/protocol.js';
import { advancePersonalGoal, behaviorOf, decisionScore, learnFromDecision } from './bot_behavior.js';
import { reachableTiles } from './bot_movement.js';
import { botPantry, foodTarget } from './household_stock.js';
import { observeNearbyPlaces, rememberPlaces } from './bot_scouting.js';
import { distance, tileIndex, tilePoint, type Bot, type BotAction, type World } from './world.js';

export type SearchResource = 'food' | 'wood';
const directions = [
  ['west', -6, 0], ['east', 6, 0], ['north', 0, -6], ['south', 0, 6],
  ['northwest', -5, -5], ['northeast', 5, -5], ['southwest', -5, 5], ['southeast', 5, 5],
] as const;
const recentTripMs = 65_000;

export function planResourceSearch(world: World, bot: Bot, resource: SearchResource): BotAction[] {
  const behavior = behaviorOf(bot);
  const visited = new Set<number>();
  const origin = bot.position;
  const urgency = resource === 'food' ? Math.max(0, 1 - botPantry(world, bot).food / foodTarget(world, bot, 3)) : 1;
  const candidates = directions.flatMap(([direction, dx, dy], index) => {
    const x = Math.max(0, Math.min(worldSize - 1, origin.x + dx));
    const y = Math.max(0, Math.min(worldSize - 1, origin.y + dy));
    const target = tileIndex(x, y);
    const tile = world.tiles[target];
    if ((x === origin.x && y === origin.y) || visited.has(target) || tile.building || tile.ground === 'river') return [];
    visited.add(target);
    const choice = (resource === 'food' ? 'Food' : 'Wood') + ' ' + direction;
    const previous = behavior.searchVisits?.[choice];
    const nearbyVisit = previous && distance(tilePoint(previous.tile), { x, y }) <= 6 && world.time - previous.at < recentTripMs;
    const score = decisionScore(bot, 'search', choice, urgency) - (nearbyVisit ? 0.85 : 0);
    const action: BotAction = { name: 'explore', target, resource, trial: { decision: 'search', choice, situation: urgency } };
    return [{ action, score, order: (index + directions.length - (behavior.searchTurn ?? 0)) % directions.length }];
  });
  return candidates.sort((first, second) => second.score - first.score || first.order - second.order).map(candidate => candidate.action);
}

const rememberedEmptySearches = 16;

export function readyToWidenFoodSearch(bot: Bot): boolean {
  return bot.missedMeals > 0 && (bot.behavior?.emptyFoodSearches?.length ?? 0) >= 2;
}

export function planWiderFoodSearch(world: World, bot: Bot): BotAction | undefined {
  const emptyTargets = behaviorOf(bot).emptyFoodSearches ?? [];
  const emptyPlaces = emptyTargets.map(tilePoint);
  const reachable = reachableTiles(world, bot.position);
  const desiredDistance = Math.min(18, 8 + emptyTargets.length);
  let bestTarget: number | undefined;
  let bestScore = -Infinity;
  for (const [target, seen] of reachable.entries()) {
    if (seen < 0 || emptyTargets.includes(target)) continue;
    const point = tilePoint(target);
    const tilesAway = distance(bot.position, point);
    if (tilesAway === 0 || tilesAway > desiredDistance + 6) continue;
    const novelty = Math.min(12, ...emptyPlaces.map(place => distance(place, point)));
    const score = novelty * 2 - Math.abs(tilesAway - desiredDistance);
    if (score <= bestScore) continue;
    bestScore = score;
    bestTarget = target;
  }
  if (bestTarget === undefined) return;
  return { name: 'explore', resource: 'food', target: bestTarget,
    trial: { decision: 'search', choice: 'Search farther', situation: Math.min(1, bot.missedMeals / 2) } };
}

function isUsable(world: World, tile: number, resource: SearchResource): boolean {
  const place = world.tiles[tile];
  return Boolean(resource === 'food' ? place.berries : place.tree);
}

export function rememberCurrentSurroundings(world: World, bot: Bot): void {
  const behavior = behaviorOf(bot);
  const discovery = behavior.searchDiscovery;
  const nearby = observeNearbyPlaces(world, bot.position);
  if (discovery && isUsable(world, discovery.tile, discovery.resource)) nearby.unshift(discovery.tile);
  else delete behavior.searchDiscovery;
  rememberPlaces(bot, nearby);
}

export function finishResourceSearch(world: World, bot: Bot, action: BotAction, route: Point[]): void {
  if (!action.resource || !action.trial) {
    rememberPlaces(bot, observeNearbyPlaces(world, bot.position));
    return;
  }
  const { resource, trial, target } = action;
  const behavior = behaviorOf(bot);
  (behavior.searchVisits ??= {})[trial.choice] = { tile: target, at: world.time };
  behavior.searchTurn = ((behavior.searchTurn ?? 0) + 1) % directions.length;
  const places = [...new Set(route.flatMap(point => observeNearbyPlaces(world, point)))];
  let usable = places.filter(index => isUsable(world, index, resource));
  if (resource === 'food' && bot.missedMeals && usable.length) {
    const reachable = reachableTiles(world, bot.position);
    usable = usable.filter(index => reachable[index] >= 0);
  }
  usable.sort((first, second) => distance(bot.position, tilePoint(first)) - distance(bot.position, tilePoint(second)));
  rememberPlaces(bot, [...usable, ...places]);
  const found = usable[0] !== undefined;
  if (resource === 'food' && bot.missedMeals) {
    if (found) delete behavior.emptyFoodSearches;
    else {
      const emptyTargets = behavior.emptyFoodSearches ?? [];
      behavior.emptyFoodSearches = [...emptyTargets.filter(tile => tile !== target), target].slice(-rememberedEmptySearches);
    }
  }
  if (found) {
    behavior.searchDiscovery = { tile: usable[0], resource };
    advancePersonalGoal(bot, 'discovery');
  }
  learnFromDecision(bot, trial, found ? 0.65 : -0.30,
    found ? 'Spotted usable ' + resource + ' on this route.' : 'This route had no usable ' + resource + '.', world.time);
}
