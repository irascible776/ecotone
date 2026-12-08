import type { SpecialistSkill } from '../shared/protocol.js';
import { advancePersonalGoal, behaviorOf, feelProud } from './bot_behavior.js';
import { settings } from './settings.js';
import { botHasSkill, type Bot, type BotAction } from './world.js';

export function recordSkillWork(bot: Bot, skill: SpecialistSkill): void {
  const experience = behaviorOf(bot).experience ??= {};
  const points = experience[skill] = (experience[skill] ?? 0) + 1;
  if (!botHasSkill(bot, skill)) return;
  advancePersonalGoal(bot, 'craft');
  if (points % 4 === 0) feelProud(bot, 4);
}

export function workTimeReduction(bot: Bot, skill: SpecialistSkill): number {
  if (!botHasSkill(bot, skill)) return 0;
  const experience = bot.behavior?.experience?.[skill] ?? 0;
  return Math.min(40, Math.floor(experience / 4) * 8);
}

export function workDuration(bot: Bot, action: BotAction): number {
  if (action.name === 'practice skill') return settings.practiceMs;
  if (action.name === 'talk') return settings.chatMs;
  if (action.name === 'learn toolmaking') return settings.practiceMs;
  if (action.name === 'craft tool') return Math.round(3000 * (1 - workTimeReduction(bot, 'toolmaker') / 100));
  const skill = action.name === 'build shelter' ? 'builder' : action.name === 'cut tree' ? 'lumberjack' :
    action.name === 'tend field' ? 'farmer' : undefined;
  return skill ? Math.round(settings.workMs * (1 - workTimeReduction(bot, skill) / 100)) : settings.workMs;
}
