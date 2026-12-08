import { specialistSkills, type Skill, type SpecialistSkill } from '../shared/protocol.js';
import { behaviorOf, showBotBubble } from './bot_behavior.js';
import { addBotHistory, nextRandom, type Bot, type World } from './world.js';

export function countPrimarySkills(world: World): Record<Skill, number> {
  const count = { farmer: 0, builder: 0, lumberjack: 0, fisher: 0, toolmaker: 0, gatherer: 0 };
  for (const bot of world.bots) count[bot.skill]++;
  return count;
}

export function chooseNewbornPrimarySkill(world: World, inherited: SpecialistSkill[]): Skill {
  const count = countPrimarySkills(world);
  const leastSpecialists = Math.min(...inherited.map(skill => count[skill]));
  if (count.gatherer < leastSpecialists) return 'gatherer';
  const candidates = inherited.filter(skill => count[skill] === leastSpecialists);
  return candidates[Math.floor(nextRandom(world) * candidates.length)] ?? 'gatherer';
}

export function reconsiderPrimarySkill(world: World, bot: Bot): void {
  const behavior = behaviorOf(bot);
  behavior.ownerSelectedSkill ??= Object.values(world.ownerCommands).some(receipt => receipt.botId === bot.id);
  if (behavior.ownerSelectedSkill) return;

  const count = countPrimarySkills(world);
  const options: Skill[] = [...(bot.additionalSkills ?? []), 'gatherer'];
  const better = options.reduce((best, candidate) => count[candidate] < count[best] ? candidate : best, bot.skill);
  if (count[bot.skill] - count[better] < 2) return;

  const former = bot.skill;
  bot.additionalSkills = specialistSkills.filter(skill => skill !== better &&
    (skill === former || bot.additionalSkills?.includes(skill)));
  bot.skill = better;
  addBotHistory(world, bot.id, 'Switched primary work from ' + former + ' to ' + better + ' to fill a colony need.');
  showBotBubble(bot, world.time, 'thought', 'The colony could use another ' + better + '.');
}
