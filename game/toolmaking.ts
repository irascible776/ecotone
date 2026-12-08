import { worldSize, type ToolKind } from '../shared/protocol.js';
import { canPlaceBuilding, connectedBuildingEntrance as buildingEntrance } from './bot_housing.js';
import { clearRouteCache } from './bot_movement.js';
import { behaviorOf, showBotBubble } from './bot_behavior.js';
import { initializeEconomy, fulfillToolOrder, payBuildingFee, placeToolOrder, prices, walletFor } from './household_economy.js';
import { botPantry, foodTarget, homeId, residentsOf } from './household_stock.js';
import { preferredTool } from './household_food_plan.js';
import { recordSkillWork } from './bot_skills.js';
import { addBotHistory, botHasSkill, distance, tileIndex, tilePoint, type Bot, type BotAction, type World } from './world.js';

const buildWood = 4;
const trainingSessions = 3;
const economyJobs = new Set(['build school', 'learn toolmaking', 'build workshop', 'order tool', 'craft tool', 'plough field', 'sell food', 'buy food']);

function terrainNear(world: World, origin: number, radius: number): number[] {
  const point = tilePoint(origin);
  const choices: number[] = [];
  for (let y = Math.max(0, point.y - radius); y <= Math.min(worldSize - 1, point.y + radius); y++) {
    for (let x = Math.max(0, point.x - radius); x <= Math.min(worldSize - 1, point.x + radius); x++) {
      const index = tileIndex(x, y);
      const tile = world.tiles[index];
      if (index === world.hall || distance(point, { x, y }) > radius || tile.ground !== 'grass' || tile.field ||
          tile.building || tile.tree || tile.berries !== undefined || world.bots.some(bot => bot.action?.target === index)) continue;
      choices.push(index);
    }
  }
  return choices.sort((a, b) => distance(point, tilePoint(a)) - distance(point, tilePoint(b)) || a - b);
}

function desiredTool(world: World, home: number): ToolKind | undefined {
  const tool = preferredTool(world, home);
  const wallet = walletFor(world, home);
  return tool && !wallet.tools[tool] && !initializeEconomy(world).orders.some(order =>
    order.buyer === home && order.tool === tool && order.status === 'pending') ? tool : undefined;
}

function findWorkingBench(world: World, bot: Bot): number | undefined {
  const home = homeId(world, bot);
  const economy = initializeEconomy(world);
  const own = walletFor(world, home).workshop;
  if (own !== undefined && world.tiles[own]?.building === 'workshop') return own;
  // A replacement maker can use a bench left behind by the previous maker.
  for (const [house, wallet] of Object.entries(economy.wallets)) {
    const workshop = wallet.workshop;
    if (workshop !== undefined && world.tiles[workshop]?.building === 'workshop' &&
        !residentsOf(world, Number(house)).some(resident => botHasSkill(resident, 'toolmaker'))) return workshop;
  }
}

export function needsToolWood(world: World, bot: Bot): boolean {
  const economy = initializeEconomy(world);
  const home = homeId(world, bot);
  const wallet = walletFor(world, home);
  const pantry = botPantry(world, bot);
  if (botHasSkill(bot, 'lumberjack') || pantry.food < foodTarget(world, bot, 1)) return false;
  if (!economy.school && botHasSkill(bot, 'builder')) return wallet.coins >= prices.school && pantry.wood < buildWood;
  if (botHasSkill(bot, 'toolmaker') && findWorkingBench(world, bot) === undefined) return wallet.coins >= prices.workshop && pantry.wood < buildWood;
  if (!Object.values(economy.wallets).some(entry => entry.workshop !== undefined)) return false;
  const tool = desiredTool(world, home);
  return Boolean(tool && wallet.coins >= prices[tool].coins && pantry.wood < prices[tool].wood);
}

export function economyJob(world: World, bot: Bot): BotAction | undefined {
  const economy = initializeEconomy(world);
  const home = homeId(world, bot);
  const pantry = botPantry(world, bot);
  const wallet = walletFor(world, home);
  if (bot.missedMeals || pantry.food < foodTarget(world, bot, 1)) {
    if (economy.marketFood && wallet.coins >= prices.buyFood) return { name: 'buy food', target: world.hall };
    return;
  }
  if (pantry.food < foodTarget(world, bot, 2)) return;
  const needsBuildingMoney = (botHasSkill(bot, 'builder') || botHasSkill(bot, 'toolmaker')) && wallet.coins < 3;
  if (needsBuildingMoney && pantry.food > foodTarget(world, bot, 2) && economy.treasury >= prices.sellFood) {
    return { name: 'sell food', target: world.hall };
  }
  if (economy.school === undefined && botHasSkill(bot, 'builder') && pantry.wood >= buildWood && wallet.coins >= prices.school &&
      !world.bots.some(other => other.action?.name === 'build school')) {
    const plot = terrainNear(world, world.hall, 4).find(lot => canPlaceBuilding(world, lot));
    if (plot !== undefined) return { name: 'build school', target: plot };
  }
  const makers = world.bots.filter(other => botHasSkill(other, 'toolmaker'));
  const pending = economy.orders.filter(order => order.status === 'pending');
  const busy = world.bots.some(other => other.action?.name === 'learn toolmaking');
  if (economy.school !== undefined && !busy && !botHasSkill(bot, 'toolmaker') && bot.adultAt <= world.time &&
      (makers.length === 0 || pending.length >= 2 * makers.length)) {
    const door = buildingEntrance(world, economy.school);
    if (door !== undefined) return { name: 'learn toolmaking', target: door };
  }
  if (botHasSkill(bot, 'toolmaker')) {
    const bench = findWorkingBench(world, bot);
    if (bench === undefined && pantry.wood >= buildWood && wallet.coins >= prices.workshop &&
        !world.bots.some(other => homeId(world, other) === home && other.action?.name === 'build workshop')) {
      const plot = terrainNear(world, home, 4).find(lot => canPlaceBuilding(world, lot));
      if (plot !== undefined) return { name: 'build workshop', target: plot };
    }
    const order = pending.find(entry => !world.bots.some(other => other.action?.orderId === entry.id));
    const door = bench === undefined ? undefined : buildingEntrance(world, bench);
    if (order && door !== undefined) return { name: 'craft tool', target: door, orderId: order.id };
  }
  if (Object.values(economy.wallets).some(entry => entry.workshop !== undefined)) {
    const tool = desiredTool(world, home);
    if (tool && wallet.coins >= prices[tool].coins && pantry.wood >= prices[tool].wood) return { name: 'order tool', target: world.hall, tool };
    if (tool && wallet.coins < prices[tool].coins && pantry.food > foodTarget(world, bot, 2) && economy.treasury >= prices.sellFood) {
      return { name: 'sell food', target: world.hall };
    }
  }
  if (botHasSkill(bot, 'farmer') && wallet.tools.plough && !pantryNeedsExistingField(world, home)) {
    const plot = terrainNear(world, home, 4)[0];
    if (plot !== undefined) return { name: 'plough field', target: plot };
  }
}

function pantryNeedsExistingField(world: World, home: number): boolean {
  return world.tiles.filter(({ field }) => field && (field.home ?? world.hall) === home).length >= (home === world.hall ? 5 : 3);
}

export { buildingEntrance };

export function finishEconomyJob(world: World, bot: Bot, action: BotAction): boolean {
  if (!economyJobs.has(action.name)) return false;
  const economy = initializeEconomy(world);
  const home = homeId(world, bot);
  const wallet = walletFor(world, home);
  const pantry = botPantry(world, bot);
  const tile = world.tiles[action.target];
  let note: string | undefined;
  if (action.name === 'build school' || action.name === 'build workshop') {
    const school = action.name === 'build school';
    const available = school ? economy.school === undefined && botHasSkill(bot, 'builder') : wallet.workshop === undefined && botHasSkill(bot, 'toolmaker');
    if (available && !tile.building && !tile.field && tile.ground === 'grass' && pantry.wood >= buildWood &&
        canPlaceBuilding(world, action.target) && payBuildingFee(world, bot, school ? prices.school : prices.workshop)) {
      pantry.wood -= buildWood;
      if (school) { tile.building = 'school'; economy.school = action.target; }
      else { tile.building = 'workshop'; wallet.workshop = action.target; }
      clearRouteCache(world);
      note = school ? 'Built the communal toolmaking school.' : 'Built a household toolmaking workshop.';
    }
  } else if (action.name === 'learn toolmaking' && economy.school !== undefined &&
      buildingEntrance(world, economy.school) === action.target && !botHasSkill(bot, 'toolmaker')) {
    recordSkillWork(bot, 'toolmaker');
    if ((behaviorOf(bot).experience?.toolmaker ?? 0) >= trainingSessions) {
      bot.additionalSkills = [...(bot.additionalSkills ?? []), 'toolmaker'];
      note = 'Learned toolmaking at the school.';
    } else note = 'Practiced toolmaking at the school.';
  } else if (action.name === 'order tool' && action.tool && action.target === world.hall) {
    const nextId = economy.nextOrderId;
    if (placeToolOrder(world, home, action.tool) && economy.nextOrderId !== nextId) {
      note = 'Reserved wood and coins for a ' + action.tool + ' order.';
    }
  } else if (action.name === 'craft tool' && action.orderId && botHasSkill(bot, 'toolmaker')) {
    const bench = findWorkingBench(world, bot);
    if (bench === undefined || action.target !== buildingEntrance(world, bench)) return true;
    const order = fulfillToolOrder(world, action.orderId, home);
    if (order) {
      recordSkillWork(bot, 'toolmaker');
      note = 'Made and delivered a ' + order.tool + '. The order paid ' + order.coins + ' coins.';
      if (wallet.workshop !== bench) note += ' Used the vacant workshop.';
    }
  } else if (action.name === 'plough field' && wallet.tools.plough && botHasSkill(bot, 'farmer') &&
      !pantryNeedsExistingField(world, home) && !tile.field && !tile.building && !tile.tree && tile.berries === undefined &&
      tile.ground === 'grass' && distance(tilePoint(home), bot.position) <= 4) {
    tile.field = { home, fertility: 60 };
    recordSkillWork(bot, 'farmer');
    note = 'Opened a new farm plot with the plough.';
  } else if (action.name === 'sell food' && action.target === world.hall && pantry.food > foodTarget(world, bot, 2) && economy.treasury >= prices.sellFood) {
    pantry.food--;
    economy.marketFood++;
    economy.treasury -= prices.sellFood;
    wallet.coins += prices.sellFood;
    note = 'Sold one food to earn ' + prices.sellFood + ' coin.';
  } else if (action.name === 'buy food' && action.target === world.hall && economy.marketFood > 0 && wallet.coins >= prices.buyFood) {
    economy.marketFood--;
    economy.treasury += prices.buyFood;
    wallet.coins -= prices.buyFood;
    if (bot.missedMeals) bot.missedMeals = 0;
    else bot.food++;
    note = 'Bought food at the town hall for ' + prices.buyFood + ' coins.';
  }
  if (note) { addBotHistory(world, bot.id, note); showBotBubble(bot, world.time, 'thought', note); }
  return true;
}
