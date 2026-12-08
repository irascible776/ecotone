import type { HouseholdFoodPlan, ToolKind } from '../shared/protocol.js';
import { fishStock, nearestFishingBank } from './fishing.js';
import { residentsOf } from './household_stock.js';
import { currentFertility, productiveFertility } from './soil.js';
import { botHasSkill, type World } from './world.js';

const riverTripWithFarm = 8;
const riverTripWithoutFarm = 11;

export function householdFoodPlan(world: World, home: number): HouseholdFoodPlan {
  const residents = residentsOf(world, home);
  const farmer = residents.some(bot => botHasSkill(bot, 'farmer'));
  const fisher = residents.some(bot => botHasSkill(bot, 'fisher'));
  const bank = nearestFishingBank(world, home);
  const productiveGarden = farmer && bank && bank.steps > riverTripWithFarm && bank.steps <= riverTripWithoutFarm &&
    world.tiles.some(({ field }) => field && (field.home ?? world.hall) === home && currentFertility(field, world.time) >= productiveFertility);
  const convenient = bank && bank.steps <= (fisher ? 14 : productiveGarden ? riverTripWithFarm : riverTripWithoutFarm);
  if (convenient && (fishStock(world, bank.stretch) > 0 || !farmer)) {
    return { kind: 'river', reason: 'The river is ' + bank.steps + ' steps from home.' };
  }
  if (farmer) return { kind: 'farm', reason: convenient ? 'The nearby fish stock is low. A farmer can work the garden.' :
    'A farmer can work the garden, closer to home than the river.' };
  return { kind: 'forage', reason: 'Gathering food avoids an expensive tool and a long river trip.' };
}

export function preferredTool(world: World, home: number): ToolKind | undefined {
  const plan = householdFoodPlan(world, home);
  if (plan.kind === 'river') return 'rod';
  if (plan.kind === 'farm') {
    const fields = world.tiles.filter(({ field }) => field && (field.home ?? world.hall) === home).length;
    if (fields < (home === world.hall ? 5 : 3)) return 'plough';
  }
}
