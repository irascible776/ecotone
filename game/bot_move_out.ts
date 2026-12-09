import { behaviorOf, chooseOption, learnFromDecision, showBotBubble } from "./bot_behavior.js";
import { findShelterLot, homeDoor, isVacantShelter, moveBotIntoShelter, shelterDoor, vacantShelter } from "./bot_housing.js";
import { findRoute } from "./bot_movement.js";
import { prices, walletFor } from "./household_economy.js";
import { homeId, residentsOf, stockForHome } from "./household_stock.js";
import { settings } from "./settings.js";
import { addBotHistory, distance, nextRandom, shelterBuildLimit, shelterCount, tilePoint, type Bot, type BotAction, type World } from "./world.js";

const starterFood = 2;

function familyAtHome(world: World, bot: Bot): Bot[] | undefined {
  const parents = bot.birth?.parents;
  if (!parents || bot.adultAt > world.time || bot.partnerId || bot.missedMeals) return;
  const residents = residentsOf(world, homeId(world, bot));
  if (residents.some(resident => parents.some(parent => parent.id === resident.id))) return residents;
}

function starterFoodToTransfer(world: World, shelter: number): number {
  return Math.max(0, starterFood - (world.households?.[shelter]?.food ?? 0));
}

function canAffordToMove(world: World, bot: Bot, food: number): boolean {
  const family = familyAtHome(world, bot);
  return family !== undefined && stockForHome(world, homeId(world, bot)).food >= 2 * (family.length - 1) + food;
}

function vacantHomeToMoveTo(world: World, bot: Bot): number | undefined {
  const candidates = world.tiles.flatMap((tile, home) => tile.building === "shelter" && isVacantShelter(world, home, bot) ? [home] : []);
  candidates.sort((first, second) => distance(bot.position, tilePoint(first)) - distance(bot.position, tilePoint(second)) || first - second);
  return candidates.find(home => canAffordToMove(world, bot, starterFoodToTransfer(world, home)) &&
    findRoute(world, bot.position, shelterDoor(world, home)!));
}

export function chooseWhetherToMoveOut(world: World, bot: Bot): BotAction | undefined {
  const behavior = bot.behavior;
  const from = homeId(world, bot);
  let request = behavior?.moveOutRequest;
  if (request && (request.until <= world.time || request.from !== from || bot.partnerId)) {
    delete behavior!.moveOutRequest;
    request = undefined;
  }
  const family = familyAtHome(world, bot);
  if (!family || bot.food || bot.wood || (behavior?.chattingUntil ?? 0) > world.time || (behavior?.teachingUntil ?? 0) > world.time ||
      (!request && (behavior?.nextMoveOutAt ?? 0) > world.time)) return;

  const shelter = request?.shelter ?? vacantHomeToMoveTo(world, bot);
  if (shelter === undefined && shelterCount(world) >= shelterBuildLimit(world)) return;
  const food = shelter === undefined ? starterFood : starterFoodToTransfer(world, shelter);
  if (!canAffordToMove(world, bot, food)) return;

  if (!request) {
    const crowded = Math.min(1, family.length / settings.shelterCapacity);
    const curiosity = behaviorOf(bot).personality.curiosity / 100;
    const score = crowded * 0.65 + curiosity * 0.35 - (shelter === undefined ? 0.48 : 0.38);
    const trial = chooseOption(bot, "shelter", ["Move out", "Stay home"], crowded, score, nextRandom(world));
    behaviorOf(bot).nextMoveOutAt = world.time + settings.moveOutRetryMs;
    if (trial.choice === "Stay home") {
      showBotBubble(bot, world.time, "thought", "I’ll stay with my family for now.");
      addBotHistory(world, bot.id, "Chose to stay in my family home.");
      return;
    }
    request = { from, until: world.time + settings.moveOutRequestMs, trial };
    behaviorOf(bot).moveOutRequest = request;
    if (shelter === undefined) {
      showBotBubble(bot, world.time, "thought", "I’d like to build a home of my own.");
      addBotHistory(world, bot.id, "Asked for a shelter so I could move out.");
    }
  }
  if (shelter === undefined || !isVacantShelter(world, shelter, bot)) return;
  const door = shelterDoor(world, shelter);
  if (door === undefined) return;
  return { name: "move out", target: door, moveToHome: shelter, trial: request.trial };
}

export function finishMoveOut(world: World, bot: Bot, home: number | undefined): void {
  const request = bot.behavior?.moveOutRequest;
  if (home === undefined || !request || request.from !== homeId(world, bot) || request.until <= world.time ||
      !isVacantShelter(world, home, bot)) return;
  const food = starterFoodToTransfer(world, home);
  if (bot.food || bot.wood || !canAffordToMove(world, bot, food)) return;
  stockForHome(world, request.from).food -= food;
  stockForHome(world, home).food += food;
  moveBotIntoShelter(world, bot, home);
  learnFromDecision(bot, request.trial, 0.4, "Moved out with enough food to start a new household.", world.time);
  addBotHistory(world, bot.id, "Moved out of my family home.");
  delete behaviorOf(bot).moveOutRequest;
}

function pendingShelterRequest(world: World, bot: Bot): boolean {
  const request = bot.behavior?.moveOutRequest;
  return request !== undefined && request.from === homeId(world, bot) && request.until > world.time &&
    request.shelter === undefined && canAffordToMove(world, bot, starterFood);
}

export function residentWaitingForShelter(world: World, id: string): Bot | undefined {
  const resident = world.bots.find(bot => bot.id === id);
  if (!resident || !pendingShelterRequest(world, resident) || vacantShelter(world) !== undefined) return;
  const stock = stockForHome(world, homeId(world, resident));
  if (stock.wood >= settings.shelterCost && walletFor(world, homeId(world, resident)).coins >= prices.shelter) return resident;
}

export function chooseShelterRequestToBuild(world: World, builder: Bot): BotAction | undefined {
  if ((builder.behavior?.nextBuildingAt ?? 0) > world.time) return;
  for (const resident of world.bots) {
    if (!resident.behavior?.moveOutRequest || !residentWaitingForShelter(world, resident.id) ||
        world.bots.some(bot => bot.action?.moveOutFor === resident.id)) continue;
    const lot = findShelterLot(world, builder, resident);
    if (lot === undefined) continue;
    const willingness = builder === resident ? 0.9 : 0.32 + behaviorOf(builder).personality.friendliness / 100;
    const trial = chooseOption(builder, "shelter", ["Build", "Wait"], 1, willingness, nextRandom(world));
    if (trial.choice === "Build") return { name: "build shelter", target: lot, trial, moveOutFor: resident.id };
    behaviorOf(builder).nextBuildingAt = world.time + 30_000;
    return;
  }
}

export function reserveFinishedShelter(world: World, resident: Bot, shelter: number): void {
  const request = behaviorOf(resident).moveOutRequest;
  if (!request) return;
  request.shelter = shelter;
  request.until = world.time + settings.moveOutRequestMs;
  addBotHistory(world, resident.id, "My new shelter is ready to move into.");
}

export function requestedShelterNeedsWood(world: World, bot: Bot): boolean {
  const home = homeId(world, bot);
  if (stockForHome(world, home).wood >= settings.shelterCost) return false;
  const residents = residentsOf(world, home);
  return residents.some(resident => pendingShelterRequest(world, resident)) && vacantShelter(world) === undefined;
}
