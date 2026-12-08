import { behaviorOf, changeTrust, chooseOption, learnFromDecision, showBotBubble } from './bot_behavior.js';
import { botPantry, foodTarget } from './household_stock.js';
import { addBotHistory, botHasSkill, nextRandom, tileIndex, type Bot, type World } from './world.js';

const claimWindowMs = 300;
export function wildResourceFor(bot: Bot): 'berries' | 'tree' | undefined {
  if (bot.action?.name === 'gather berries') return 'berries';
  if (bot.action?.name === 'gather branches' || (bot.action?.name === 'cut tree' && botHasSkill(bot, 'lumberjack'))) return 'tree';
}

export function resolveWildClaims(world: World, first: Bot): { bot: Bot; collects: boolean }[] {
  const resource = wildResourceFor(first);
  const target = first.action?.target;
  if (!resource || target === undefined) return [{ bot: first, collects: true }];
  const tile = world.tiles[target];
  const units = (resource === 'tree' ? tile.tree : tile.berries) ?? 0;
  if (units === 0) return [{ bot: first, collects: true }];
  const contenders = [first];
  for (const event of world.events) {
    if (event.due > world.time + claimWindowMs) break;
    if (event.kind !== 'bot finishes work' || event.botId === first.id) continue;
    const neighbor = world.bots.find(bot => bot.id === event.botId);
    if (neighbor && !neighbor.movement && neighbor.action?.target === target && wildResourceFor(neighbor) === resource &&
        tileIndex(neighbor.position.x, neighbor.position.y) === target && !contenders.includes(neighbor)) contenders.push(neighbor);
  }
  const unitsWanted = (bot: Bot) => bot.action?.name === "cut tree" ? units : 1;
  if (contenders.reduce((total, bot) => total + unitsWanted(bot), 0) <= units) return [{ bot: first, collects: true }];

  const choices = contenders.map(bot => {
    const behavior = behaviorOf(bot);
    const need = Math.max(0, 1 - botPantry(world, bot).food / foodTarget(world, bot, 2));
    const otherUrgency = Math.max(0, ...contenders.filter(other => other !== bot).map(other => Math.min(1, other.missedMeals / 2)));
    const empathy = (behavior.personality.empathy ?? 50) / 100 * otherUrgency * 0.55;
    const friendship = Math.max(0, ...contenders.filter(other => other !== bot).map(other => behavior.trust?.[other.id] ?? 0)) / 100;
    const preference = 0.12 + need * 0.50 + Math.min(2, bot.missedMeals) * 0.20 + (behavior.greed ?? 50) / 200 -
      behavior.personality.friendliness / 130 - friendship * 0.30 - empathy;
    const trial = chooseOption(bot, 'claim', ['Insist', 'Yield'], need, preference, nextRandom(world));
    return { bot, trial, respect: behavior.respect ?? 0 };
  });
  const insisting = choices.filter(choice => choice.trial.choice === 'Insist').sort((a, b) => b.respect - a.respect);
  const accepting = [...insisting, ...choices.filter(choice => choice.trial.choice === 'Yield')];
  let available = units;
  const winners = new Set<Bot>();
  for (const { bot } of accepting) {
    const needed = unitsWanted(bot);
    if (available < needed) continue;
    available -= needed;
    winners.add(bot);
  }
  const winner = accepting[0].bot;
  const item = resource === 'tree' ? 'the tree' : 'the last berries';
  for (const { bot, trial } of choices) {
    const collects = winners.has(bot);
    const yielded = trial.choice === 'Yield';
    const reason = collects ? 'Won a claim for ' + item + '.' : yielded ? 'Yielded ' + item + ' to ' + winner.name + '.' :
      'Lost a claim for ' + item + ' to ' + winner.name + '.';
    if (!collects && yielded) changeTrust(winner, bot, 4);
    const reward = collects ? 0.35 : yielded && !bot.missedMeals ? 0.12 : -0.25;
    learnFromDecision(bot, trial, reward, reason, world.time);
    addBotHistory(world, bot.id, reason);
    showBotBubble(bot, world.time, collects ? 'thought' : 'speech', reason);
  }
  const resolvedIds = new Set(contenders.map(bot => bot.id));
  world.events = world.events.filter(event => event.kind !== 'bot finishes work' || !resolvedIds.has(event.botId));
  return accepting.map(({ bot }) => ({ bot, collects: winners.has(bot) }));
}
