import { vacantShelter } from './bot_housing.js';
import { botPantry, foodTarget } from './household_stock.js';
import { behaviorOf, chooseOption, feelProud, learnFromDecision, showBotBubble, type DecisionTrial } from './bot_behavior.js';
import { gameDay, settings } from './settings.js';
import { colonyBedCount, nextRandom, scheduleEvent, shelterBuildLimit, shelterCount, type Bot, type BotAction, type World } from './world.js';

export type WorkDecision = { botId: string; trial: DecisionTrial };
export type ShelterDecision = WorkDecision & { previousBeds: number };
export type BirthDecision = { childId: string; parents: WorkDecision[]; reviewAt?: number };

export function rankFoodWork(world: World, bot: Bot, work: BotAction[]): BotAction[] {
  if (bot.missedMeals) return work;
  const foodWork = work.filter(action => action.name === 'tend field' || action.name === 'gather berries');
  if (foodWork.length === 0) return work;
  const situation = Math.min(1, botPantry(world, bot).food / foodTarget(world, bot, 4));
  const farm = foodWork.filter(action => action.name === 'tend field');
  const berries = foodWork.filter(action => action.name === 'gather berries');
  const ripe = farm.some(action => (world.tiles[action.target].field?.readyAt ?? Infinity) <= world.time);
  const preference = ripe ? 0.45 : situation - 0.45;
  const [first, second] = farm.length && berries.length &&
    chooseOption(bot, 'food', ['Farm', 'Gather'], situation, preference, nextRandom(world)).choice === 'Gather' ?
    [berries, farm] : [farm, berries];
  const ordered = [...first, ...second].map((action): BotAction => ({
    ...action, trial: { decision: 'food', choice: action.name === 'tend field' ? 'Farm' : 'Gather', situation },
  }));
  let nextFood = 0;
  return work.map(action => action.name === 'tend field' || action.name === 'gather berries' ? ordered[nextFood++] : action);
}

export function finishFarmDecision(world: World, bot: Bot, tile: number, trial: DecisionTrial | undefined, previousReadyAt: number | undefined, food: number): void {
  const field = world.tiles[tile].field;
  if (!field) return;
  if (previousReadyAt === undefined && field.readyAt !== undefined && trial) {
    (world.foodDecisions ??= {})[tile] = { botId: bot.id, trial };
    return;
  }
  if (food === 0) return;
  const planting = world.foodDecisions?.[tile];
  if (planting && world.foodDecisions) delete world.foodDecisions[tile];
  const planter = world.bots.find(candidate => candidate.id === planting?.botId);
  const result = 'The harvest yielded ' + food + ' food.';
  if (planting && planter) learnFromDecision(planter, planting.trial, food * 0.25 - 0.14, result, world.time);
  if (trial && planter !== bot) learnFromDecision(bot, trial, food * 0.25, result, world.time);
}

export function finishGatherDecision(world: World, bot: Bot, trial: DecisionTrial | undefined, gathered: boolean): void {
  if (trial) learnFromDecision(bot, trial, gathered ? 0.40 : -0.20,
    gathered ? 'Gathered food immediately.' : 'The berry bush was empty on arrival.', world.time);
}

export function considerBuilding(world: World, bot: Bot, target: number): BotAction | undefined {
  const spareBeds = colonyBedCount(world) - world.bots.length;
  const nearCapacity = vacantShelter(world) === undefined && world.bots.length < settings.maximumBots &&
    shelterCount(world) < shelterBuildLimit(world);
  if (!nearCapacity || botPantry(world, bot).wood < settings.shelterCost) return;
  const behavior = behaviorOf(bot);
  if ((behavior.nextBuildingAt ?? 0) > world.time) return;
  if (behavior.buildWaitTrial) {
    learnFromDecision(bot, behavior.buildWaitTrial, spareBeds === 0 ? -0.20 : 0.10,
      spareBeds === 0 ? 'The colony remained at capacity.' : 'The colony still had a spare bed.', world.time);
    delete behavior.buildWaitTrial;
  }
  const situation = Math.min(1, Math.max(0, 1 - spareBeds / 2));
  const trial = chooseOption(bot, 'shelter', ['Build', 'Wait'], situation, (spareBeds <= 0 ? 0.7 : 0.05) + (behavior.pride ?? 0) / 500, nextRandom(world));
  if (trial.choice === 'Build') return { name: 'build shelter', target, trial };
  behavior.nextBuildingAt = world.time + 30_000;
  behavior.buildWaitTrial = trial;
  showBotBubble(bot, world.time, 'thought', 'I’ll check whether we need another shelter soon.');
}

export function recordBuiltShelter(world: World, bot: Bot, target: number, trial: DecisionTrial | undefined, previousBeds: number): void {
  if (!trial) return;
  (world.shelterDecisions ??= {})[target] = { botId: bot.id, trial, previousBeds };
  scheduleEvent(world, world.time + 2 * gameDay, { kind: 'review shelter', tile: target });
}

export function reviewBuiltShelter(world: World, tile: number): void {
  const decisions = world.shelterDecisions;
  const pending = decisions?.[tile];
  if (!decisions || !pending) return;
  delete decisions[tile];
  const builder = world.bots.find(bot => bot.id === pending.botId);
  if (!builder) return;
  const occupied = world.bots.some(bot => bot.behavior?.home === tile);
  const useful = occupied || world.bots.length > pending.previousBeds;
  if (occupied) {
    const behavior = behaviorOf(builder);
    behavior.respect = Math.min(100, (behavior.respect ?? 0) + 8);
    feelProud(builder, 12);
  }
  learnFromDecision(builder, pending.trial, useful ? 0.65 : -0.30,
    useful ? 'The new shelter made room for the colony.' : 'The shelter used wood and its beds stayed spare.', world.time);
}

export function pairingDecision(world: World, bot: Bot, partner: Bot): DecisionTrial {
  const situation = Math.min(1, botPantry(world, bot).food / foodTarget(world, bot, 4));
  const trust = behaviorOf(bot).trust?.[partner.id] ?? 0;
  const crowding = Math.max(0, world.bots.length / settings.maximumBots - 0.5) * 0.50;
  return chooseOption(bot, 'pairing', ['Pair', 'Wait'], situation, 0.42 + situation * 0.18 + trust / 300 - crowding, nextRandom(world));
}

export function reviewPreviousBirths(world: World): void {
  const outstanding = world.birthDecisions ?? [];
  world.birthDecisions = outstanding.filter(entry => (entry.reviewAt ?? 0) > world.time);
  for (const entry of outstanding) {
    if ((entry.reviewAt ?? 0) > world.time) continue;
    const child = world.bots.find(bot => bot.id === entry.childId);
    const supported = Boolean(child && child.missedMeals === 0);
    for (const { botId, trial } of entry.parents) {
      const parent = world.bots.find(bot => bot.id === botId);
      if (!parent) continue;
      learnFromDecision(parent, trial, supported ? 0.68 : -0.45,
        supported ? 'The household supported the child through a game day.' : 'The child went hungry or was lost.', world.time);
    }
  }
}
