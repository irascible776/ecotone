import { type BotBubble, type BotWorkEffect, type Decision, type DecisionLesson, type GoalKind, type Personality, type SpecialistSkill } from '../shared/protocol.js';
import type { Bot } from './world.js';

type ValueWeights = { baseline: number; situation: number };
export type DecisionTrial = { decision: Decision; choice: string; situation: number };
export type BerryTip = { from: string; tile: number; until: number };
export type BotBehavior = {
  personality: Personality;
  feelings?: { at: number; confidence: number; frustration: number };
  values?: Partial<Record<Decision, Record<string, ValueWeights>>>;
  lessons?: Partial<Record<Decision, DecisionLesson>>;
  trust?: Record<string, number>;
  greed?: number;
  respect?: number;
  pride?: number;
  foodDecision?: string;
  goalProgress?: number;
  nextChatAt?: number;
  chattingUntil?: number;
  searchVisits?: Record<string, { tile: number; at: number }>;
  searchTurn?: number;
  emptyFoodSearches?: number[];
  lastFoodRequest?: { neighborId: string; at: number };
  searchDiscovery?: { tile: number; resource: "food" | "wood" };
  experience?: Partial<Record<SpecialistSkill, number>>;
  ownerSelectedSkill?: boolean;
  bubble?: BotBubble;
  workEffect?: BotWorkEffect;
  nextScoutAt?: number;
  scoutDirection?: number;
  waitTrial?: DecisionTrial;
  buildWaitTrial?: DecisionTrial;
  nextBuildingAt?: number;
  nextMoveOutAt?: number;
  moveOutRequest?: { from: number; until: number; trial: DecisionTrial; shelter?: number };
  nextPairingAt?: number;
  nextFamilyVisitAt?: number;
  familyVisit?: { until: number; guestId?: string };
  declinedFamilyVisit?: { hostId: string; until: number };
  discoveredBerry?: number;
  scoutedBerries?: number[];
  berryTip?: BerryTip;
  home?: number;
  nextSocialAt?: number;
  teachingUntil?: number;
};

export function startingPersonality(id: string): Personality {
  let seed = 0;
  for (const character of id) seed = (Math.imul(seed, 31) + character.charCodeAt(0)) >>> 0;
  const personalitySeed = (Math.imul(seed, 2654435761) >>> 0) / 4294967296;
  const socialSeed = (Math.imul(seed + 83, 2246822519) >>> 0) / 4294967296;
  const empathySeed = (Math.imul(seed + 219, 1597334677) >>> 0) / 4294967296;
  return { curiosity: 30 + Math.floor(personalitySeed * 41), friendliness: 30 + Math.floor(socialSeed * 41),
    empathy: 30 + Math.floor(empathySeed * 41) };
}

export function behaviorOf(bot: Bot): BotBehavior {
  const behavior = bot.behavior ??= { personality: startingPersonality(bot.id) };
  behavior.personality.empathy ??= startingPersonality(bot.id).empathy;
  behavior.greed ??= startingPersonality("greed:" + bot.id).curiosity;
  return behavior;
}

export function inheritPersonality(child: Bot, first: Bot, second: Bot, curiosityRoll: number, friendlinessRoll: number): void {
  const firstTraits = behaviorOf(first).personality;
  const secondTraits = behaviorOf(second).personality;
  behaviorOf(child).personality = {
    curiosity: Math.round(0.1 * (firstTraits.curiosity + secondTraits.curiosity) + 80 * curiosityRoll),
    friendliness: Math.round(0.1 * (firstTraits.friendliness + secondTraits.friendliness) + 80 * friendlinessRoll),
    empathy: Math.round(0.1 * ((firstTraits.empathy ?? 50) + (secondTraits.empathy ?? 50)) +
      0.8 * (startingPersonality(child.id).empathy ?? 50)),
  };
}

const goalTarget = 3;
export function personalGoal(behavior: BotBehavior) {
  const { curiosity, friendliness } = behavior.personality;
  const kind: GoalKind = friendliness >= 55 && friendliness > curiosity ? 'company' : curiosity >= 55 ? 'discovery' : 'craft';
  return { kind, progress: behavior.goalProgress ?? 0, target: goalTarget };
}

export function feelProud(bot: Bot, amount: number): void {
  const behavior = behaviorOf(bot);
  behavior.pride = Math.min(100, (behavior.pride ?? 0) + amount);
}

export function advancePersonalGoal(bot: Bot, activity: GoalKind): void {
  const behavior = behaviorOf(bot);
  const goal = personalGoal(behavior);
  if (activity !== goal.kind || goal.progress >= goal.target) return;
  behavior.goalProgress = goal.progress + 1;
  if (behavior.goalProgress === goal.target) feelProud(bot, 15);
}

export function feelingsAt(behavior: BotBehavior, time: number) {
  const feelings = behavior.feelings;
  if (!feelings) return { confidence: 0, frustration: 0 };
  const remaining = Math.pow(0.5, (time - feelings.at) / 120_000);
  return { confidence: Math.round(feelings.confidence * remaining), frustration: Math.round(feelings.frustration * remaining) };
}

function expectedOutcome(weights: ValueWeights, situation: number): number {
  return weights.baseline + weights.situation * situation;
}

export function decisionScore(bot: Bot, decision: Decision, choice: string, situation: number): number {
  const weights = bot.behavior?.values?.[decision]?.[choice];
  return weights ? expectedOutcome(weights, situation) : 0;
}

export function chooseOption(bot: Bot, decision: Decision, options: readonly [string, string], situation: number, firstPreference: number, roll: number): DecisionTrial {
  const firstScore = decisionScore(bot, decision, options[0], situation);
  const secondScore = decisionScore(bot, decision, options[1], situation);
  const first = roll < 0.05 || (roll >= 0.1 && firstScore + firstPreference >= secondScore);
  return { decision, choice: options[first ? 0 : 1], situation };
}

export function learnFromDecision(bot: Bot, trial: DecisionTrial, reward: number, result: string, time: number): void {
  const behavior = behaviorOf(bot);
  const values = behavior.values ??= {};
  const options = values[trial.decision] ??= {};
  const weights = options[trial.choice] ??= { baseline: 0, situation: 0 };
  const before = expectedOutcome(weights, trial.situation);
  const change = 0.15 * (reward - before);
  weights.baseline += change;
  weights.situation += change * trial.situation;
  (behavior.lessons ??= {})[trial.decision] = {
    decision: trial.decision, choice: trial.choice, result, reward, before, after: expectedOutcome(weights, trial.situation),
  };
  const feelings = feelingsAt(behavior, time);
  behavior.feelings = {
    at: time,
    confidence: Math.max(0, Math.min(100, feelings.confidence + Math.round(reward * 12))),
    frustration: Math.max(0, Math.min(100, feelings.frustration - Math.round(reward * 14))),
  };
}

export function changeTrust(bot: Bot, other: Bot, amount: number): void {
  const trust = behaviorOf(bot).trust ??= {};
  trust[other.id] = Math.max(-100, Math.min(100, (trust[other.id] ?? 0) + amount));
}

export function showBotBubble(bot: Bot, time: number, kind: BotBubble['kind'], text: string): void {
  const behavior = behaviorOf(bot);
  if (kind === 'thought' && behavior.bubble?.kind === 'speech' && behavior.bubble.until > time) return;
  behavior.bubble = { kind, text, at: time, until: time + (kind === 'speech' ? 4_500 : 3_000) };
}

export function showWorkResult(bot: Bot, time: number, kind: BotWorkEffect["kind"], target: BotWorkEffect["target"], text: string): void {
  behaviorOf(bot).workEffect = { kind, target, text, at: time, until: time + 3_000 };
}
