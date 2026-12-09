import { householdFoodPlan } from "./household_food_plan.js";
import { worldSize, type BotView, type EcosystemSetup, type ToolKind, type CrossingDiscovery, type CompostLearningView, type CompostLesson, type HistoryEntry, type Point, type SpecialistSkill, type Stock, type Tile, type WorldView, specialistSkills } from "../shared/protocol.js";
import { gameDay, settings } from "./settings.js";
import { feelingsAt, personalGoal, startingPersonality, type BotBehavior, type DecisionTrial } from "./bot_behavior.js";
import type { DeliveryDetour, CrossingPlan } from "./construction_learning.js";
import { emptyWallet, type Economy } from "./household_economy.js";
import { firstMealDelay } from "./bot_meals.js";
import { workTimeReduction } from "./bot_skills.js";
import type { SearchResource } from "./bot_search.js";
import { homeId, residentsOf } from "./household_stock.js";
import { currentFertility } from "./soil.js";
import type { BirthDecision, ShelterDecision, WorkDecision } from "./colony_choices.js";

export type Action = "cut tree" | "gather branches" | "gather berries" | "tend field" | "build shelter" | "return to hall" | "deliver supplies" | "explore" | "scout" | "go home" | "practice skill" | "talk" | "fish" | "build school" | "learn toolmaking" | "build workshop" |
  "order tool" | "craft tool" | "plough field" | "sell food" | "buy food" | "build crossing" | "propose family" | "visit town hall" | "move out" | "eat carried food" | "ask for food";
export type BotAction = {
  name: Action; target: number; trial?: DecisionTrial; mentorId?: string; skill?: SpecialistSkill; companionId?: string; resource?: SearchResource; tool?: ToolKind; orderId?: string; stretch?: number;
  moveToHome?: number; moveOutFor?: string; fishingHome?: number; crossing?: CrossingPlan; origin?: number; travelSteps?: number
};
export type Bot = Omit<BotView, "compostLearning" | "lifeStage" | "bubble" | "growth" | "workEffect" | "household" | "nextMealAt" | "crossingDiscovery" | "foodDecision"> & {
  adultAt: number;
  grandparentIds?: string[];
  partnerId?: string;
  memory: number[];
  action?: BotAction;
  behavior?: BotBehavior;
  compostWeights: { bias: number; depletedSoil: number };
  lastCompostLesson?: CompostLesson;
};
export type GameEvent =
  | { kind: "bot thinks" | "bot arrives" | "bot finishes work" | "meal" | "old age"; botId: string }
  | { kind: "berries regrow" | "review shelter"; tile: number }
  | { kind: "compost ready"; tile: number; home?: number }
  | { kind: "new trees" | "new day" | "review birth" };
export type ScheduledEvent = GameEvent & { due: number; sequence: number };
export type SkillAssignment = { botId: string; skill: Bot["skill"]; additionalSkills?: SpecialistSkill[] };
export type World = {
  formatVersion: 1; id: string; name?: string; time: number; revision: number; randomSeed: number;
  tiles: Tile[]; bots: Bot[]; stock: Stock; hall: number; hallCapacity?: number;
  households?: Record<number, Stock>;
  vacantShelterSince?: Record<number, number>;
  mealsStaggered?: boolean;
  lifespanDays?: number;
  economy?: Economy;
  allowCrossingInvention?: boolean;
  deliveryDetours?: Record<number, DeliveryDetour>;
  crossingDiscoveries?: Record<string, CrossingDiscovery>;
  events: ScheduledEvent[]; nextSequence: number; history: HistoryEntry[];
  nextHistoryId: number; nextBotId: number; births: number;
  compostApplied: Record<string, { botId: string; depletion: number; before: number; prediction: number }>;
  foodDecisions?: Record<number, WorkDecision>;
  shelterDecisions?: Record<number, ShelterDecision>;
  birthDecisions?: BirthDecision[];
  ownerCommands: Record<string, SkillAssignment>;
};

export function tileIndex(x: number, y: number): number { return y * worldSize + x; }
export function tilePoint(index: number): Point { return { x: index % worldSize, y: Math.floor(index / worldSize) }; }
export function distance(a: Point, b: Point): number { return Math.abs(a.x - b.x) + Math.abs(a.y - b.y); }

export function botHasSkill(bot: Bot, skill: SpecialistSkill): boolean {
  return bot.skill === skill || (bot.additionalSkills?.includes(skill) ?? false);
}

export function colonyBedCount(world: World): number {
  return (world.hallCapacity ?? settings.hallCapacity) + world.tiles.filter(tile => tile.building === "shelter").length * settings.shelterCapacity;
}

/**
 * Returns the maximum number of shelters the colony allows for its current population,
 * scaling up smoothly with growth while hard-capping idle hut sprawl.
 */
export function shelterBuildLimit(world: World): number {
  return Math.min(Math.ceil(settings.maximumBots / 2), Math.max(3, Math.ceil(world.bots.length * 0.65)));
}

export function shelterCount(world: World): number {
  return world.tiles.filter(tile => tile.building === "shelter").length;
}

export function nextRandom(world: World): number {
  world.randomSeed = (Math.imul(world.randomSeed, 1664525) + 1013904223) >>> 0;
  return world.randomSeed / 4294967296;
}

export function scheduleEvent(world: World, due: number, event: GameEvent): void {
  const entry = { ...event, due, sequence: world.nextSequence++ };
  let low = 0, high = world.events.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (world.events[mid].due <= due) low = mid + 1;
    else high = mid;
  }
  world.events.splice(low, 0, entry);
}

export function updateSavedLifespan(world: World): void {
  // Older checkpoints scheduled deaths using a 15-day lifespan.
  const savedLifespan = world.lifespanDays ?? 15;
  if (savedLifespan === settings.lifespanDays) return;
  const extension = (settings.lifespanDays - savedLifespan) * gameDay;
  for (const event of world.events) {
    if (event.kind === "old age") event.due += extension;
  }
  world.events.sort((first, second) => first.due - second.due || first.sequence - second.sequence);
  world.lifespanDays = settings.lifespanDays;
}

export function addBotHistory(world: World, botId: string, text: string): void {
  world.history.push({ id: world.nextHistoryId++, botId, time: world.time, text });
}

export function addBot(world: World, name: string, skill: Bot["skill"], sex: Bot["sex"], position: Point, startingAgeDays = 0): Bot {
  const ordinal = world.nextBotId++;
  const bot: Bot = {
    id: "bot-" + ordinal, name, skill, sex, position, task: "Looking for work",
    food: 0, wood: 0, missedMeals: 0,
    adultAt: world.time + (startingAgeDays > 0 ? Math.max(0, 1 - startingAgeDays) : 4) * gameDay,
    memory: [], compostWeights: { bias: 0, depletedSoil: 0 }
  };
  world.bots.push(bot);
  scheduleEvent(world, world.time + 50 * world.bots.length, { kind: "bot thinks", botId: bot.id });
  scheduleEvent(world, world.time + firstMealDelay(ordinal), { kind: "meal", botId: bot.id });
  scheduleEvent(world, world.time + (settings.lifespanDays - startingAgeDays) * gameDay, { kind: "old age", botId: bot.id });
  return bot;
}

function seedFromId(id: string): number {
  let seed = 90231;
  for (const ch of id) seed = (Math.imul(seed, 31) + ch.charCodeAt(0)) >>> 0;
  return seed || 90231;
}

const starterSpots: Point[] = [{ x: 22, y: 20 }, { x: 13, y: 22 }, { x: 20, y: 23 }, { x: 10, y: 22 }, { x: 18, y: 22 }, { x: 23, y: 21 }];
const starterAges = [2, 5, 3, 1, 4, 2];
const starterNames = ["Rowan", "Mina", "Tej", "Ira", "Soren", "Lia"];

export function createWorld(id = "alder-basin", setup?: EcosystemSetup): World {
  const customName = setup?.name?.trim();
  const starterBots = setup?.bots.length ? setup.bots : undefined;
  const world: World = {
    formatVersion: 1, id, ...(customName ? { name: customName } : {}), time: 0, revision: 0,
    randomSeed: setup ? seedFromId(id) : 90231, tiles: [], bots: [],
    stock: { food: starterBots ? Math.max(6, starterBots.length * 2) : 8, wood: 0, compost: 2 }, hall: tileIndex(20, 22),
    ...(starterBots && starterBots.length > settings.hallCapacity ? { hallCapacity: starterBots.length } : {}),
    events: [], nextSequence: 1, history: [], nextHistoryId: 1, nextBotId: 1,
    births: 0, households: {}, mealsStaggered: true, lifespanDays: settings.lifespanDays, compostApplied: {}, foodDecisions: {}, shelterDecisions: {}, birthDecisions: [], ownerCommands: {},
  };
  for (let y = 0; y < worldSize; y++) for (let x = 0; x < worldSize; x++) {
    const bank = 34 + Math.floor(Math.sin(y / 6) * 1.7 + Math.cos(y / 5));
    const farBank = x >= 38 && y >= 8 && y <= 33 && y !== 12;
    world.tiles.push({ ground: x >= bank && !farBank ? (y === 12 ? "bridge" : "river") : "grass" });
  }
  const setPath = (x: number, y: number) => {
    const tile = world.tiles[tileIndex(x, y)];
    if (tile.ground === "grass") tile.ground = "path";
  };
  for (let x = 8; x <= 33; x++) setPath(x, 22);
  for (let y = 10; y <= 31; y++) setPath(23, y);
  for (let x = 23; x <= 28; x++) setPath(x, 12);
  for (let x = 23; x <= 33; x++) setPath(x, 20);
  world.tiles[tileIndex(20, 21)].building = "hall";
  for (const [x, y, fertility] of [[10, 20, 38], [13, 20, 85], [10, 24, 48], [13, 24, 76]]) {
    world.tiles[tileIndex(x, y)].field = { fertility };
  }
  for (const [x, y] of [[9, 19], [11, 19], [8, 21], [12, 25], [9, 24], [26, 15], [29, 16], [12, 28], [15, 20], [38, 15], [38, 24], [38, 27], [38, 30], [38, 32]]) {
    world.tiles[tileIndex(x, y)].berries = 2;
  }
  const trees = [[24, 17], [26, 16], [28, 11], [29, 13], [20, 17], [25, 19]];
  for (let attempt = 0; attempt < 340 && trees.length < 62; attempt++) {
    const x = 2 + Math.floor(nextRandom(world) * 30);
    const y = 2 + Math.floor(nextRandom(world) * 36);
    if ((x < 17 && y < 12) || (x > 22 && y < 16) || (x < 13 && y > 27) || (x > 23 && y > 30)) {
      if (!trees.some(([tx, ty]) => Math.abs(x - tx) + Math.abs(y - ty) < 2)) trees.push([x, y]);
    }
  }
  for (const [x, y] of trees) { const tile = world.tiles[tileIndex(x, y)]; if (tile.ground === "grass" && !tile.berries) tile.tree = 3; }

  if (starterBots) {
    starterBots.forEach((entry, index) => {
      const name = entry.name?.trim() || starterNames[index] || `Colonist ${index + 1}`;
      const pos = starterSpots[index % starterSpots.length];
      const age = starterAges[index % starterAges.length];
      const bot = addBot(world, name, entry.skill, entry.sex, pos, age);
      const extra = specialistSkills.filter(skill => skill !== "toolmaker" && skill !== entry.skill && entry.additionalSkills?.includes(skill));
      if (extra.length) bot.additionalSkills = extra;
      bot.behavior = { personality: startingPersonality(bot.id), ownerSelectedSkill: true };
    });
  } else {
    addBot(world, "Rowan", "lumberjack", "female", { x: 22, y: 20 }, 2);
    addBot(world, "Mina", "farmer", "female", { x: 13, y: 22 }, 5);
    addBot(world, "Tej", "builder", "male", { x: 20, y: 23 }, 3);
    addBot(world, "Ira", "gatherer", "male", { x: 10, y: 22 }, 1);
  }
  scheduleEvent(world, settings.treeRegrowMs, { kind: "new trees" });
  scheduleEvent(world, gameDay, { kind: "new day" });
  return world;
}

export function compostScoreAtDepletion(bot: Bot, depletion: number): number {
  return bot.compostWeights.bias + bot.compostWeights.depletedSoil * depletion;
}

export function publicWorld(world: World, serverTime = Date.now()): WorldView {
  const pendingByBot = new Map<string, CompostLearningView["pending"]>();
  for (const [index, applied] of Object.entries(world.compostApplied)) {
    const harvestAt = world.tiles[Number(index)].field?.readyAt;
    if (harvestAt === undefined) continue;
    const pending = pendingByBot.get(applied.botId) ?? [];
    pending.push({ field: tilePoint(Number(index)), fertilityBefore: applied.before, score: applied.prediction, harvestAt });
    pendingByBot.set(applied.botId, pending);
  }
  const mealTimes = new Map(world.events.flatMap(event => event.kind === "meal" ? [[event.botId, event.due] as const] : []));
  const namesById = new Map(world.bots.map(bot => [bot.id, bot.name]));
  const foodPlans = new Map<number, ReturnType<typeof householdFoodPlan>>();
  const bots = world.bots.map((bot): BotView => {
    const { id, name, skill, additionalSkills, sex, birth, position, movement, task, food, wood, missedMeals } = bot;
    const lifeStage = bot.adultAt <= world.time ? "adult" : "child";
    const pending = pendingByBot.get(id) ?? [];
    const lastLesson = bot.lastCompostLesson && { ...bot.lastCompostLesson, field: { ...bot.lastCompostLesson.field } };
    const compostLearning = botHasSkill(bot, "farmer") || lastLesson || pending.length > 0 ? {
      healthyScore: compostScoreAtDepletion(bot, 0),
      depletedScore: compostScoreAtDepletion(bot, 1),
      pending,
      lastLesson,
    } : undefined;
    const behavior = bot.behavior ?? { personality: startingPersonality(id) };
    const trust = Object.entries(behavior.trust ?? {}).flatMap(([friendId, value]) => {
      const friendName = namesById.get(friendId);
      return friendName === undefined ? [] : [{ name: friendName, value }];
    });
    const goal = personalGoal(behavior);
    const growth = {
      personality: { ...behavior.personality }, ...feelingsAt(behavior, world.time), trust,
      lessons: Object.values(behavior.lessons ?? {}).map(lesson => ({ ...lesson })),
      experience: { ...behavior.experience },
      home: behavior.home === undefined ? undefined : tilePoint(behavior.home),
      respect: behavior.respect ?? 0, greed: behavior.greed,
      pride: behavior.pride ?? 0, goal: goal && { ...goal },
      workSpeed: Object.fromEntries(specialistSkills.map(skill => [skill, workTimeReduction(bot, skill)])),
    };
    const bubble = behavior.bubble && behavior.bubble.until > world.time ? { ...behavior.bubble } : undefined;
    const workEffect = behavior.workEffect && behavior.workEffect.until > world.time ?
      { ...behavior.workEffect, target: { ...behavior.workEffect.target } } : undefined;
    const home = homeId(world, bot);
    const rawStock = home === world.hall ? world.stock : world.households?.[home] ?? { food: 0, wood: 0, compost: 0 };
    const stock = { ...rawStock };
    const wallet = world.economy?.wallets[home] ?? emptyWallet();
    const orders = world.economy?.orders.filter(order => order.buyer === home && order.status === "pending").map(order => order.tool);
    let foodPlan = foodPlans.get(home);
    if (!foodPlan) { foodPlan = householdFoodPlan(world, home); foodPlans.set(home, foodPlan); }
    const household = {
      stock, foodPlan: { ...foodPlan }, residents: residentsOf(world, home).length, partner: namesById.get(bot.partnerId ?? ''),
      coins: wallet.coins, bait: wallet.bait, tools: { ...wallet.tools }, orders,
      workshop: wallet.workshop === undefined ? undefined : tilePoint(wallet.workshop)
    };
    const crossing = world.crossingDiscoveries?.[id];
    return {
      household,
      foodDecision: behavior.foodDecision,
      crossingDiscovery: crossing && { ...crossing, bank: { ...crossing.bank }, farBank: { ...crossing.farBank } },
      nextMealAt: mealTimes.get(id),
      id, name, skill,
      additionalSkills: additionalSkills && [...additionalSkills],
      sex, lifeStage,
      birth: birth && { parents: [{ ...birth.parents[0] }, { ...birth.parents[1] }], inheritedSkills: [...birth.inheritedSkills] },
      position: { ...position },
      movement: movement && { startedAt: movement.startedAt, stepMs: movement.stepMs, path: movement.path.map(point => ({ ...point })) },
      task, food, wood, missedMeals, compostLearning, bubble, workEffect, growth,
    };
  });
  const housing = { beds: colonyBedCount(world), populationLimit: settings.maximumBots };
  const tiles = world.tiles.map(tile => {
    if (!tile.field) return { ...tile };
    const field = tile.field.fallowSince === undefined ? { ...tile.field } :
      { ...tile.field, fertility: currentFertility(tile.field, world.time) };
    return { ...tile, field };
  });
  const economy = world.economy;
  const market = economy && {
    treasury: economy.treasury, food: economy.marketFood,
    school: economy.school === undefined ? undefined : tilePoint(economy.school)
  };
  return {
    market,
    id: world.id,
    time: world.time,
    serverTime,
    revision: world.revision,
    stock: { ...world.stock },
    tiles,
    bots,
    housing,
    history: world.history.slice(-35).map(entry => ({ ...entry })),
  };
}
