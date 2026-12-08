import { homeId } from './household_stock.js';
import { botPantry, foodTarget } from './household_stock.js';
import { worldSize, type Point } from '../shared/protocol.js';
import { advancePersonalGoal, behaviorOf, changeTrust, chooseOption, feelingsAt, learnFromDecision, personalGoal, showBotBubble } from './bot_behavior.js';
import { settings } from './settings.js';
import { addBotHistory, distance, nextRandom, tileIndex, tilePoint, type Bot, type BotAction, type World } from './world.js';

const scoutOffsets = [[-8, 0], [8, 0], [0, -9], [0, 9], [-7, -5], [7, 5], [-7, 5], [7, -5]];

export function rememberPlaces(bot: Bot, places: number[]): void {
  bot.memory = [...new Set([...places, ...bot.memory])].slice(0, settings.rememberedPlaces);
}

export function observeNearbyPlaces(world: World, { x, y }: Point): number[] {
  const seen: number[] = [];
  for (let dy = -settings.vision; dy <= settings.vision; dy++) {
    const reach = settings.vision - Math.abs(dy);
    for (let dx = -reach; dx <= reach; dx++) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= worldSize || ny >= worldSize) continue;
      const index = tileIndex(nx, ny);
      const tile = world.tiles[index];
      if (tile.tree !== undefined || tile.berries !== undefined || tile.field) seen.push(index);
    }
  }
  return seen;
}

export function considerScouting(world: World, bot: Bot): BotAction[] {
  const behavior = behaviorOf(bot);
  behavior.nextScoutAt ??= world.time + 8_000 + Math.floor(nextRandom(world) * 32_000);
  if (world.time < behavior.nextScoutAt) return [];
  const meal = world.events.find(event => event.kind === 'meal' && event.botId === bot.id);
  if (meal && meal.due - world.time < settings.scoutMealBufferMs) return [];

  behavior.nextScoutAt = world.time + settings.scoutIntervalMs;
  const situation = behavior.personality.curiosity / 100;
  const { confidence, frustration } = feelingsAt(behavior, world.time);
  const discoveryGoal = personalGoal(behavior).kind === 'discovery' ? 0.17 : 0;
  const preference = 0.12 + situation * 0.32 + (confidence - frustration) / 500 + discoveryGoal;
  const trial = chooseOption(bot, 'scouting', ['Scout', 'Wait'], situation, preference, nextRandom(world));
  if (trial.choice === 'Wait') {
    behavior.waitTrial = trial;
    showBotBubble(bot, world.time, 'thought', 'I’ll wait close to home.');
    return [];
  }

  const origin = tilePoint(homeId(world, bot));
  const possibleOffsets = origin.x >= 24 ? [...scoutOffsets, [38 - origin.x, 0]] : scoutOffsets;
  const direction = behavior.scoutDirection ?? Math.floor(nextRandom(world) * possibleOffsets.length);
  behavior.scoutDirection = (direction + 1) % possibleOffsets.length;
  return possibleOffsets.map((_, index) => possibleOffsets[(direction + index) % possibleOffsets.length]).flatMap(([dx, dy]) => {
    const x = origin.x + dx;
    const y = origin.y + dy;
    if (x < 0 || y < 0 || x >= worldSize || y >= worldSize) return [];
    const target = tileIndex(x, y);
    const tile = world.tiles[target];
    return tile.building || tile.ground === 'river' ? [] : [{ name: 'scout' as const, target, trial }];
  });
}

export function finishScoutTrip(world: World, bot: Bot, trial: NonNullable<BotAction['trial']>): void {
  const behavior = behaviorOf(bot);
  const places = observeNearbyPlaces(world, bot.position);
  const discovered = places.filter(tile => !bot.memory.includes(tile));
  const pastBerries = behavior.scoutedBerries ?? [];
  const berry = discovered.find(tile => Boolean(world.tiles[tile].berries) && !pastBerries.includes(tile));
  const trees = discovered.filter(tile => Boolean(world.tiles[tile].tree)).length;
  rememberPlaces(bot, places);
  if (berry !== undefined) {
    behavior.discoveredBerry = berry;
    behavior.scoutedBerries = [berry, ...pastBerries].slice(0, settings.rememberedPlaces);
    addBotHistory(world, bot.id, 'Found a new berry patch while scouting.');
  }
  if (berry !== undefined || trees > 0) advancePersonalGoal(bot, 'discovery');
  const reward = berry !== undefined ? 0.75 : trees > 0 ? 0.30 : -0.20;
  const result = berry !== undefined ? 'Found a berry patch.' : trees > 0 ? 'Found a source of wood.' : 'Returned without a new resource.';
  learnFromDecision(bot, trial, reward, result, world.time);
}

export function shareBerryDiscovery(world: World, bot: Bot): void {
  const behavior = bot.behavior;
  const tile = behavior?.discoveredBerry;
  if (!behavior || tile === undefined) return;
  delete behavior.discoveredBerry;
  if (!world.tiles[tile].berries) return;
  const recipient = world.bots.find(other => other !== bot && !other.movement &&
    distance(other.position, bot.position) <= 2 && !other.memory.includes(tile) && !other.behavior?.berryTip);
  if (!recipient) return;
  const situation = behavior.personality.friendliness / 100;
  const trial = chooseOption(bot, 'sharing', ['Share', 'Keep quiet'], situation, 0.28 + situation * 0.3, nextRandom(world));
  if (trial.choice === 'Keep quiet') {
    learnFromDecision(bot, trial, -0.05, 'Kept the discovery to myself.', world.time);
    return;
  }
  const spot = tilePoint(tile);
  const tip = behaviorOf(recipient);
  tip.berryTip = { from: bot.id, tile, until: world.time + settings.berryTipMs };
  rememberPlaces(recipient, [tile]);
  showBotBubble(bot, world.time, 'speech', 'I found berries near (' + spot.x + ', ' + spot.y + ').');
  showBotBubble(recipient, world.time, 'speech', 'Thanks, ' + bot.name + '. I’ll remember.');
  addBotHistory(world, bot.id, 'Told ' + recipient.name + ' about a berry patch.');
  addBotHistory(world, recipient.id, 'Learned where to find berries from ' + bot.name + '.');
}

export function workSuggestedByBerryTip(world: World, bot: Bot): BotAction | undefined {
  const behavior = bot.behavior;
  const tip = behavior?.berryTip;
  if (!behavior || !tip) return;
  if (tip.until <= world.time || !world.tiles[tip.tile].berries) {
    finishBerryTip(world, bot, tip.tile, false);
    return;
  }
  const trust = behavior.trust?.[tip.from] ?? 0;
  if (botPantry(world, bot).food >= foodTarget(world, bot, 4 + (behavior.personality.curiosity + trust) / 100)) return;
  return { name: 'gather berries', target: tip.tile };
}

export function finishBerryTip(world: World, bot: Bot, tile: number, gathered: boolean): void {
  const behavior = bot.behavior;
  const tip = behavior?.berryTip;
  if (!behavior || !tip || tip.tile !== tile) return;
  delete behavior.berryTip;
  const source = world.bots.find(other => other.id === tip.from);
  if (!source) return;
  const result = gathered ? bot.name + ' gathered berries from my tip.' : 'The berry tip went unused.';
  const sourceBehavior = behaviorOf(source);
  learnFromDecision(source, { decision: 'sharing', choice: 'Share', situation: sourceBehavior.personality.friendliness / 100 }, gathered ? 0.65 : -0.12, result, world.time);
  if (!gathered) return;
  changeTrust(bot, source, 8);
  changeTrust(source, bot, 3);
  addBotHistory(world, source.id, result);
  addBotHistory(world, bot.id, 'Found berries using ' + source.name + '’s tip.');
}
