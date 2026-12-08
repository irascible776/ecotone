import { botPantry, canWorkField, homeId } from "./household_stock.js";
import { showWorkResult } from "./bot_behavior.js";
import { compostFertilityBoost, currentFertility, productiveFertility, type Field } from "./soil.js";
import { settings } from "./settings.js";
import { addBotHistory, botHasSkill, compostScoreAtDepletion, nextRandom, scheduleEvent, tilePoint, type Bot, type World } from "./world.js";

const foodFromSoil = (fertility: number) => fertility >= 76 ? 3 : fertility >= productiveFertility ? 2 : 1;
const compostCost = 0.25;
const harvestFertilityCost = 12;

export function canTryFirstCompost(world: World, bot: Bot, index: number, field: Field): boolean {
  return botPantry(world, bot).compost > 0 && currentFertility(field, world.time) < productiveFertility &&
    !bot.lastCompostLesson && bot.compostWeights.bias === 0 && bot.compostWeights.depletedSoil === 0 &&
    !world.compostApplied[index] && !Object.values(world.compostApplied).some(applied => applied.botId === bot.id);
}

function applyCompost(world: World, bot: Bot, index: number, field: Field): void {
  const before = field.plantedFertility ?? field.fertility;
  const depletion = 1 - before / 100;
  const prediction = compostScoreAtDepletion(bot, depletion);
  world.compostApplied[index] = { botId: bot.id, depletion, before, prediction };
  const fertilityGain = Math.min(compostFertilityBoost, 100 - field.fertility);
  field.fertility += fertilityGain;
  field.plantedFertility = Math.min(100, before + compostFertilityBoost);
  botPantry(world, bot).compost--;
  showWorkResult(bot, world.time, "compost", tilePoint(index), "Applied compost · soil +" + fertilityGain);
  addBotHistory(world, bot.id, "Applied compost. The next harvest will show its effect.");
}

function learnFromHarvest(world: World, index: number, food: number, fertilityAfterHarvest: number): void {
  const applied = world.compostApplied[index];
  if (!applied) return;
  delete world.compostApplied[index];
  const farmer = world.bots.find(candidate => candidate.id === applied.botId);
  if (!farmer) return;

  const foodWithoutCompost = foodFromSoil(applied.before);
  const extraFood = food - foodWithoutCompost;
  const fertilityWithoutCompost = Math.max(0, applied.before - harvestFertilityCost);
  const fertilityCarriedForward = Math.max(0, fertilityAfterHarvest - fertilityWithoutCompost);
  const soilRecoveryCredit = 0.5 * applied.depletion * (fertilityCarriedForward / compostFertilityBoost);
  const reward = extraFood + soilRecoveryCredit - compostCost;
  const scoreBefore = compostScoreAtDepletion(farmer, applied.depletion);
  const change = 0.1 * (reward - scoreBefore);
  farmer.compostWeights.bias += change;
  farmer.compostWeights.depletedSoil += change * applied.depletion;
  farmer.lastCompostLesson = {
    field: tilePoint(index), harvestedAt: world.time, fertilityBefore: applied.before,
    foodWithoutCompost, foodWithCompost: food, compostCost, soilRecoveryCredit, reward,
    scoreBefore, scoreAfter: compostScoreAtDepletion(farmer, applied.depletion),
  };
  addBotHistory(world, farmer.id, "Learned from compost: " + extraFood + " extra food, soil recovery +" + soilRecoveryCredit.toFixed(2) + ", reward " + reward.toFixed(2) + ".");
}

export function plantOrHarvestField(world: World, bot: Bot, index: number, field: Field): void {
  if (!botHasSkill(bot, "farmer") || !canWorkField(world, bot, index)) return;
  if (field.readyAt !== undefined) {
    if (world.time < field.readyAt) {
      if (canTryFirstCompost(world, bot, index, field)) applyCompost(world, bot, index, field);
      return;
    }
    const food = foodFromSoil(field.plantedFertility ?? field.fertility);
    bot.food += food;
    field.fertility = Math.max(0, field.fertility - harvestFertilityCost);
    delete field.readyAt;
    delete field.plantedFertility;
    field.fallowSince = world.time;
    learnFromHarvest(world, index, food, field.fertility);
    showWorkResult(bot, world.time, "harvest", tilePoint(index), "Harvested " + food + " food");
    addBotHistory(world, bot.id, "Harvested " + food + " food.");
    scheduleEvent(world, world.time + settings.compostReadyMs, { kind: "compost ready", tile: index, home: homeId(world, bot) });
    return;
  }

  if (field.fallowSince !== undefined) {
    field.fertility = currentFertility(field, world.time);
    delete field.fallowSince;
  }
  if (canTryFirstCompost(world, bot, index, field)) {
    applyCompost(world, bot, index, field);
  } else if (botPantry(world, bot).compost > 0 && field.fertility < 100) {
    const depletion = 1 - field.fertility / 100;
    const prediction = compostScoreAtDepletion(bot, depletion);
    const experiment = nextRandom(world) < 0.1;
    if (experiment ? nextRandom(world) < 0.5 : prediction > 0) applyCompost(world, bot, index, field);
  }
  field.plantedFertility = field.fertility;
  field.readyAt = world.time + settings.cropGrowthMs;
  addBotHistory(world, bot.id, "Planted a field.");
}
