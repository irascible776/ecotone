import { worldSize } from '../shared/protocol.js';
import { chooseOption, learnFromDecision, showBotBubble, showWorkResult } from './bot_behavior.js';
import { findRoute } from './bot_movement.js';
import { recordSkillWork, workTimeReduction } from './bot_skills.js';
import { initializeEconomy, walletFor } from './household_economy.js';
import { botPantry, foodTarget, homeId } from './household_stock.js';
import { addBotHistory, distance, nextRandom, tileIndex, tilePoint, type Bot, type BotAction, type World } from './world.js';

const fishCapacity = 6;
const fishRecoveryMs = 90_000;
const bankWidth = 6;

export function fishStock(world: World, stretch: number, commit = false): number {
  const pool = world.economy?.fish[stretch];
  const regenerated = pool ? Math.floor((world.time - pool.updatedAt) / fishRecoveryMs) : 0;
  const stock = pool ? Math.min(fishCapacity, pool.stock + regenerated) : fishCapacity;
  if (commit) {
    const updatedAt = stock === fishCapacity ? world.time : (pool?.updatedAt ?? world.time) + regenerated * fishRecoveryMs;
    initializeEconomy(world).fish[stretch] = { stock, updatedAt };
  }
  return stock;
}

function stretchAtBank(world: World, bank: number): number | undefined {
  const point = tilePoint(bank);
  if (world.tiles[bank].building || world.tiles[bank].ground === 'river') return;
  for (const [dx, dy] of [[-1,0], [1,0], [0,-1], [0,1]]) {
    const x = point.x + dx, y = point.y + dy;
    if (x < 0 || y < 0 || x >= worldSize || y >= worldSize) continue;
    if (world.tiles[tileIndex(x,y)].ground === 'river') return Math.floor(y / bankWidth);
  }
}

const banksByTiles = new WeakMap<World['tiles'], { tile: number; stretch: number }[]>();
function riverbanks(world: World): { tile: number; stretch: number }[] {
  const cached = banksByTiles.get(world.tiles);
  if (cached) return cached;
  const banks = world.tiles.flatMap((_, tile) => {
    const stretch = stretchAtBank(world, tile);
    return stretch === undefined ? [] : [{ tile, stretch }];
  });
  banksByTiles.set(world.tiles, banks);
  return banks;
}

const accessByTiles = new WeakMap<World['tiles'], Map<number, { stretch: number; steps: number } | undefined>>();
export function forgetRiverbanks(world: World) { banksByTiles.delete(world.tiles); accessByTiles.delete(world.tiles); }

export function nearestFishingBank(world: World, home: number): { stretch: number; steps: number } | undefined {
  let access = accessByTiles.get(world.tiles);
  if (!access) { access = new Map(); accessByTiles.set(world.tiles, access); }
  if (access.has(home)) return access.get(home);
  const origin = tilePoint(home);
  const candidates = riverbanks(world).map(bank => ({ ...bank, estimate: distance(origin, tilePoint(bank.tile)) }))
    .filter(bank => bank.estimate <= 15).sort((a,b) => a.estimate - b.estimate);
  let best: { stretch: number; steps: number } | undefined;
  for (const bank of candidates.slice(0, 8)) {
    if (best && bank.estimate >= best.steps) break;
    const path = findRoute(world, origin, bank.tile);
    if (path && (!best || path.length - 1 < best.steps)) best = { stretch: bank.stretch, steps: path.length - 1 };
  }
  access.set(home, best);
  return best;
}

export function fishingJobs(world: World, bot: Bot, preferred = false, reachable?: Int16Array): BotAction[] {
  const home = homeId(world, bot);
  const wallet = walletFor(world, home);
  const ownsRods = wallet.tools.rod;
  if (!ownsRods || (wallet.triedRod && !bot.missedMeals && botPantry(world, bot).food >= foodTarget(world, bot, preferred ? 3.5 : 1.5))) return [];
  const active = world.bots.filter(other => homeId(world, other) === home && other.action?.name === 'fish').length;
  if (active >= ownsRods) return [];
  const live = riverbanks(world).filter(({ tile, stretch }) => !world.tiles[tile].building &&
    (reachable === undefined || reachable[tile] >= 0) && fishStock(world, stretch) > 0);
  return live.sort((a, b) => distance(bot.position, tilePoint(a.tile)) - distance(bot.position, tilePoint(b.tile)))
    .slice(0, 6).map(({ tile, stretch }) => ({ name: 'fish', target: tile, stretch }));
}

export function startFishing(world: World, bot: Bot, action: BotAction): number | undefined {
  const home = homeId(world, bot);
  const wallet = walletFor(world, home);
  if (!wallet.tools.rod || action.stretch === undefined || stretchAtBank(world, action.target) !== action.stretch || !fishStock(world, action.stretch)) return;
  const need = bot.missedMeals ? 1 : Math.max(0, 1 - botPantry(world, bot).food / foodTarget(world, bot, 3));
  action.fishingHome = home;
  const trial = wallet.bait > 0 ? chooseOption(bot, 'bait', ['Use bait', 'Fish without bait'], need, need - 0.55, nextRandom(world)) :
    { decision: 'bait' as const, choice: 'Fish without bait', situation: need };
  action.trial = trial;
  if (trial.choice === 'Use bait') wallet.bait--;
  showBotBubble(bot, world.time, 'thought', trial.choice === 'Use bait' ? 'I’ll spend bait for a quicker catch.' : 'I’ll fish without bait.');
  return Math.round((trial.choice === 'Use bait' ? 4000 : 10000) * (1 - workTimeReduction(bot, 'fisher') / 100));
}

export function finishFishing(world: World, bot: Bot, action: BotAction): void {
  if (action.stretch === undefined || action.fishingHome !== homeId(world, bot) || !action.trial) return;
  const stock = fishStock(world, action.stretch, true);
  const bait = action.trial.choice === 'Use bait';
  const reward = (stock ? 1 : -0.25) - (bait ? 0.22 : 0.45 * action.trial.situation);
  learnFromDecision(bot, action.trial, reward, stock ? 'Caught a fish.' : 'The river stretch ran out before the catch.', world.time);
  if (!stock) return;
  initializeEconomy(world).fish[action.stretch].stock--;
  walletFor(world, action.fishingHome).triedRod = true;
  if (bot.missedMeals) bot.missedMeals = 0;
  else bot.food++;
  recordSkillWork(bot, 'fisher');
  if ((bot.behavior?.experience?.fisher ?? 0) >= 3 && bot.skill !== 'fisher' && !bot.additionalSkills?.includes('fisher')) {
    bot.additionalSkills = [...(bot.additionalSkills ?? []), 'fisher'];
    addBotHistory(world, bot.id, 'Learned fishing through successful catches.');
  }
  showWorkResult(bot, world.time, 'fish', tilePoint(action.target), 'Caught a fish');
  addBotHistory(world, bot.id, bait ? 'Caught a fish using bait.' : 'Caught a fish without bait.');
}

export function turnBerryIntoBait(world: World, bot: Bot): boolean {
  const wallet = walletFor(world, homeId(world, bot));
  if (!wallet.tools.rod || wallet.bait > 0 || botPantry(world, bot).food < foodTarget(world, bot, 2)) return false;
  wallet.bait += 2;
  addBotHistory(world, bot.id, 'Made two bait from a freshly picked berry.');
  return true;
}
