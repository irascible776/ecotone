import { isNearFoodStorage } from './bot_housing.js';
import { findRoute } from './bot_movement.js';
import { botPantry, foodTarget, homeId } from './household_stock.js';
import { specialistSkills, type SpecialistSkill } from '../shared/protocol.js';
import { advancePersonalGoal, behaviorOf, changeTrust, chooseOption, feelProud, learnFromDecision, personalGoal, showBotBubble } from './bot_behavior.js';
import { recordSkillWork } from './bot_skills.js';
import { countPrimarySkills } from './bot_specialization.js';
import { settings } from './settings.js';
import { addBotHistory, botHasSkill, distance, nextRandom, tileIndex, type Bot, type BotAction, type World } from './world.js';

const practiceIntervalMs = 150_000;
const practiceToLearnSkill = 3;
const skillActivity: Record<SpecialistSkill, string> = {
  farmer: 'prepare a field', builder: 'fit a shelter frame', lumberjack: 'cut wood safely', fisher: 'fish from the bank', toolmaker: 'make tools',
};

export function considerPractice(world: World, learner: Bot): BotAction | undefined {
  const behavior = behaviorOf(learner);
  if ((behavior.nextSocialAt ?? 0) > world.time || learner.missedMeals || botPantry(world, learner).food < foodTarget(world, learner, 3)) return;
  const mentors = world.bots.filter(teacher => teacher !== learner && !teacher.action && !teacher.movement &&
    !teacher.missedMeals && distance(teacher.position, learner.position) <= 1 &&
    (teacher.behavior?.teachingUntil ?? 0) <= world.time && (teacher.behavior?.chattingUntil ?? 0) <= world.time);
  const count = countPrimarySkills(world);
  const subjects = specialistSkills.filter(skill => skill !== 'toolmaker' && !botHasSkill(learner, skill)).sort((first, second) =>
    count[first] - count[second] || (behavior.experience?.[second] ?? 0) - (behavior.experience?.[first] ?? 0));
  for (const skill of subjects) {
    const teacher = mentors.find(bot => botHasSkill(bot, skill));
    if (!teacher) continue;
    behavior.nextSocialAt = world.time + practiceIntervalMs * (personalGoal(behavior).kind === 'craft' ? 0.8 : 1);
    behaviorOf(teacher).teachingUntil = world.time + settings.practiceMs + 250;
    showBotBubble(learner, world.time, 'speech', 'Could you show me how to ' + skillActivity[skill] + '?');
    showBotBubble(teacher, world.time, 'speech', 'Sure, ' + learner.name + '. Let’s practice.');
    return { name: 'practice skill', target: tileIndex(learner.position.x, learner.position.y), mentorId: teacher.id, skill };
  }
}

export function finishPractice(world: World, learner: Bot, action: BotAction): void {
  const { skill, mentorId } = action;
  const teacher = world.bots.find(bot => bot.id === mentorId);
  if (!skill || !teacher || !botHasSkill(teacher, skill) || teacher.movement ||
      distance(teacher.position, learner.position) > 1) return;
  recordSkillWork(learner, skill);
  changeTrust(learner, teacher, 3);
  addBotHistory(world, learner.id, 'Practiced how to ' + skillActivity[skill] + ' with ' + teacher.name + '.');
  const practice = behaviorOf(learner).experience?.[skill] ?? 0;
  if (practice < practiceToLearnSkill || botHasSkill(learner, skill)) return;
  learner.additionalSkills = specialistSkills.filter(extra => extra === skill || learner.additionalSkills?.includes(extra));
  feelProud(learner, 8);
  advancePersonalGoal(learner, 'craft');
  addBotHistory(world, learner.id, 'Learned the ' + skill + ' skill through practice.');
  showBotBubble(learner, world.time, 'thought', 'I can do this work on my own now.');
}

export function considerSharingFood(world: World, bot: Bot): void {
  if (bot.food < 1 || bot.missedMeals) return;
  const hungry = world.bots.find(other => other !== bot && other.missedMeals > 0 && !other.movement &&
    distance(other.position, bot.position) <= 1);
  if (hungry) decideWhetherToShareFood(world, bot, hungry, false);
}

function decideWhetherToShareFood(world: World, donor: Bot, hungry: Bot, fromPantry: boolean): boolean {
  const behavior = behaviorOf(donor);
  const situation = Math.min(1, hungry.missedMeals / 2);
  const willingness = behavior.personality.friendliness / 220 + (behavior.personality.empathy ?? 50) / 100 * situation * 0.5;
  const trust = (behavior.trust?.[hungry.id] ?? 0) / 400;
  const pantry = botPantry(world, donor);
  const ownNeed = pantry.food < foodTarget(world, donor, 1) ? 0.30 : 0;
  const trial = chooseOption(donor, 'sharing', ['Offer food', 'Keep food'], situation, willingness + trust - ownNeed, nextRandom(world));
  if (trial.choice === 'Keep food') {
    learnFromDecision(donor, trial, ownNeed ? 0.08 : -0.12, hungry.name + ' still needed a meal.', world.time);
    return false;
  }
  if (fromPantry) pantry.food--;
  else donor.food--;
  hungry.missedMeals = 0;
  changeTrust(hungry, donor, 12);
  behavior.respect = Math.min(100, (behavior.respect ?? 0) + 2);
  learnFromDecision(donor, trial, 0.8, 'Shared a meal with ' + hungry.name + '.', world.time);
  showBotBubble(donor, world.time, 'speech', 'Here, ' + hungry.name + '. Have something to eat.');
  showBotBubble(hungry, world.time, 'speech', 'Thanks, ' + donor.name + '. I needed that.');
  addBotHistory(world, donor.id, 'Gave one food to ' + hungry.name + '.');
  addBotHistory(world, hungry.id, 'Ate food offered by ' + donor.name + '.');
  return true;
}

const foodRequestPauseMs = 30_000;
const repeatFoodRequestMs = 120_000;

export function planFoodRequest(world: World, bot: Bot, canSearchFarther: boolean): BotAction | undefined {
  const behavior = behaviorOf(bot);
  const previous = behavior.lastFoodRequest;
  if (previous && world.time - previous.at < foodRequestPauseMs) return;
  const home = homeId(world, bot);
  const neighbors = world.bots.flatMap(other => {
    const trust = behavior.trust?.[other.id] ?? 0;
    if (other === bot || other.missedMeals || other.movement || homeId(world, other) === home ||
        (previous?.neighborId === other.id && world.time - previous.at < repeatFoodRequestMs)) return [];
    const range = trust > 0 ? 2 * settings.vision : settings.vision;
    if (distance(bot.position, other.position) > range || (!other.food && !isNearFoodStorage(world, other, other.position))) return [];
    const target = tileIndex(other.position.x, other.position.y);
    const route = findRoute(world, bot.position, target);
    if (!route || route.length - 1 > 2 * range) return [];
    return [{ other, target, preference: (trust / 100) - (route.length - 1) * 0.035 }];
  });
  neighbors.sort((first, second) => second.preference - first.preference || first.other.id.localeCompare(second.other.id));
  const best = neighbors[0];
  if (!best) return;
  const urgency = Math.min(1, bot.missedMeals / 2);
  const curiosity = behavior.personality.curiosity / 100;
  const trial = canSearchFarther
    ? chooseOption(bot, 'search', ['Ask for food', 'Search farther'], urgency,
      0.4 + urgency * 0.4 - curiosity * 0.3 + best.preference, nextRandom(world))
    : { decision: 'search' as const, choice: 'Ask for food', situation: urgency };
  if (trial.choice === 'Ask for food') return { name: 'ask for food', target: best.target, companionId: best.other.id, trial };
}

export function askNeighborForFood(world: World, bot: Bot, action: BotAction): void {
  if (!bot.missedMeals || !action.companionId || !action.trial) return;
  const neighbor = world.bots.find(other => other.id === action.companionId);
  behaviorOf(bot).lastFoodRequest = { neighborId: action.companionId, at: world.time };
  if (!neighbor || neighbor.movement || distance(neighbor.position, bot.position) > 1) {
    learnFromDecision(bot, action.trial, -0.2, 'My neighbor had already left.', world.time);
    return;
  }
  addBotHistory(world, bot.id, 'Asked ' + neighbor.name + ' for a meal.');
  showBotBubble(bot, world.time, 'speech', 'Can you spare a meal?');
  const fromPantry = neighbor.food === 0;
  const canSpareFood = !neighbor.missedMeals && (!fromPantry ||
    (isNearFoodStorage(world, neighbor, neighbor.position) && botPantry(world, neighbor).food > foodTarget(world, neighbor, 1)));
  const receivedFood = canSpareFood && decideWhetherToShareFood(world, neighbor, bot, fromPantry);
  if (!receivedFood) {
    const reason = canSpareFood ? 'I’d like to keep this food.' : 'I don’t have a meal to spare.';
    showBotBubble(neighbor, world.time, 'speech', reason);
    addBotHistory(world, bot.id, neighbor.name + ' did not share a meal.');
  }
  learnFromDecision(bot, action.trial, receivedFood ? 0.8 : -0.3,
    receivedFood ? 'My neighbor shared a meal.' : 'The request did not get me a meal.', world.time);
}

function freeToChat(world: World, bot: Bot): boolean {
  const behavior = bot.behavior;
  const meal = world.events.find(event => event.kind === 'meal' && event.botId === bot.id);
  return !bot.missedMeals && !bot.food && !bot.wood &&
    (behavior?.teachingUntil ?? 0) <= world.time && (behavior?.chattingUntil ?? 0) <= world.time &&
    botPantry(world, bot).food >= foodTarget(world, bot, 3) && (!meal || meal.due - world.time > settings.scoutMealBufferMs);
}

export function considerConversation(world: World, bot: Bot): BotAction | undefined {
  const behavior = behaviorOf(bot);
  if ((behavior.nextChatAt ?? 0) > world.time || !freeToChat(world, bot)) return;
  const companion = world.bots.filter(other => other !== bot && !other.action && !other.movement && freeToChat(world, other) &&
    distance(other.position, bot.position) <= (personalGoal(behavior).kind === 'company' ? 6 : 1)).sort((first, second) =>
      (behavior.trust?.[second.id] ?? 0) - (behavior.trust?.[first.id] ?? 0))[0];
  if (!companion) return;
  const fondness = (behavior.trust?.[companion.id] ?? 0) / 100;
  const interest = behavior.personality.friendliness / 100;
  const preference = interest - 0.44 + fondness * 0.5 + (personalGoal(behavior).kind === 'company' ? 0.27 : 0);
  const trial = chooseOption(bot, 'social', ['Talk', 'Wait'], interest, preference, nextRandom(world));
  behavior.nextChatAt = world.time + settings.chatIntervalMs;
  if (trial.choice === 'Wait') return;
  return { name: 'talk', target: tileIndex(companion.position.x, companion.position.y), companionId: companion.id, trial };
}

export function beginConversation(world: World, bot: Bot, action: BotAction): boolean {
  const companion = world.bots.find(other => other.id === action.companionId);
  if (!companion || companion.action || companion.movement || !freeToChat(world, companion) || !freeToChat(world, bot) ||
      distance(companion.position, bot.position) > 1) {
    if (action.trial) learnFromDecision(bot, action.trial, -0.2, 'My neighbor was busy when I arrived.', world.time);
    return false;
  }
  const behavior = behaviorOf(companion);
  behavior.chattingUntil = world.time + settings.chatMs + 50;
  behavior.nextChatAt = world.time + settings.chatIntervalMs;
  showBotBubble(bot, world.time, 'speech', 'Have a moment to talk, ' + companion.name + '?');
  showBotBubble(companion, world.time, 'speech', 'Sure, let’s catch up.');
  return true;
}

export function finishConversation(world: World, bot: Bot, action: BotAction): void {
  const companion = world.bots.find(other => other.id === action.companionId);
  if (!companion || companion.action || companion.movement || distance(companion.position, bot.position) > 1) {
    if (action.trial) learnFromDecision(bot, action.trial, -0.2, 'My companion had to leave.', world.time);
    return;
  }
  changeTrust(bot, companion, 5);
  changeTrust(companion, bot, 5);
  advancePersonalGoal(bot, 'company');
  advancePersonalGoal(companion, 'company');
  if (action.trial) learnFromDecision(bot, action.trial, 0.55, 'Enjoyed catching up with ' + companion.name + '.', world.time);
  addBotHistory(world, bot.id, 'Spent time with ' + companion.name + '.');
  addBotHistory(world, companion.id, 'Spent time with ' + bot.name + '.');
}
