import { worldSize } from '../shared/protocol.js';
import { clearRouteCache, findRoute } from './bot_movement.js';
import { feelProud } from './bot_behavior.js';
import { forgetRiverbanks } from './fishing.js';
import { botPantry, foodTarget, homeId } from './household_stock.js';
import { addBotHistory, botHasSkill, distance, tileIndex, tilePoint, type Bot, type BotAction, type World } from './world.js';

export type DeliveryDetour = { origin: number; destination: number; steps: number; trips: number; reviewAt: number };
export type CrossingPlan = { home: number; bank: number; farBank: number; span: number[]; origin: number; destination: number; before: number; after: number };
const maxSpan = 5;

function walkable(world: World, tile: number) {
  const ground = world.tiles[tile];
  return ground && ground.ground !== 'river' && !ground.building;
}

export function noteDeliveryDetour(world: World, bot: Bot, action: BotAction | undefined) {
  if (action?.origin === undefined || action.travelSteps === undefined || action.travelSteps < 10 ||
      action.travelSteps - distance(tilePoint(action.origin), tilePoint(action.target)) < 8) return;
  const home = homeId(world, bot);
  const log = world.deliveryDetours ??= {};
  const old = log[home];
  if (old && old.destination === action.target && distance(tilePoint(old.origin), tilePoint(action.origin)) <= 2) {
    old.trips = Math.min(8, old.trips + 1);
    old.steps = action.travelSteps;
  } else log[home] = { origin: action.origin, destination: action.target, steps: action.travelSteps, trips: 1, reviewAt: 0 };
}

function candidateCrossings(world: World, origin: number, destination: number) {
  const candidates: { bank: number; farBank: number; span: number[]; estimate: number }[] = [];
  for (const [index, tile] of world.tiles.entries()) {
    if (tile.ground !== 'river') continue;
    const point = tilePoint(index);
    for (const [dx, dy] of [[1,0], [0,1]]) {
      const x = point.x - dx, y = point.y - dy;
      if (x < 0 || y < 0) continue;
      const bank = tileIndex(x, y);
      if (!walkable(world, bank)) continue;
      const span: number[] = [];
      for (let step = 0; step <= maxSpan; step++) {
        const nx = point.x + dx * step, ny = point.y + dy * step;
        if (nx >= worldSize || ny >= worldSize) break;
        const end = tileIndex(nx, ny);
        if (world.tiles[end].ground === 'river') { span.push(end); continue; }
        if (!walkable(world, end) || span.length > maxSpan) break;
        const o = tilePoint(origin), d = tilePoint(destination);
        const near = tilePoint(bank), far = tilePoint(end);
        const direct = Math.min(distance(o, near) + distance(d, far), distance(d, near) + distance(o, far));
        candidates.push({ bank, farBank: end, span, estimate: direct + span.length });
        break;
      }
    }
  }
  return candidates.sort((a, b) => a.estimate - b.estimate || a.span.length - b.span.length || a.bank - b.bank).slice(0, 16);
}

export function compareCrossing(world: World, plan: Pick<CrossingPlan, 'origin' | 'destination' | 'span'>): { before: number; after: number } | undefined {
  const before = findRoute(world, tilePoint(plan.origin), plan.destination);
  if (!before) return;
  const preview = { ...world, tiles: world.tiles.slice() };
  for (const index of plan.span) preview.tiles[index] = { ...preview.tiles[index], ground: 'bridge' };
  const after = findRoute(preview, tilePoint(plan.origin), plan.destination);
  return after ? { before: before.length - 1, after: after.length - 1 } : undefined;
}

export function considerNewCrossing(world: World, bot: Bot): BotAction | undefined {
  const home = homeId(world, bot);
  const problem = world.deliveryDetours?.[home];
  if (world.allowCrossingInvention === false || !problem || problem.trips < 2 || problem.reviewAt > world.time || !botHasSkill(bot, 'builder') ||
      botPantry(world, bot).food < foodTarget(world, bot, 2) || world.bots.some(other => other.action?.crossing?.home === home)) return;
  problem.reviewAt = world.time + 65_000;
  const options = candidateCrossings(world, problem.origin, problem.destination);
  const plans = options.flatMap(option => {
    if (botPantry(world, bot).wood < option.span.length + 1) return [];
    const comparison = compareCrossing(world, { ...problem, span: option.span });
    if (!comparison || comparison.before - comparison.after < 6) return [];
    const plan = { home, origin: problem.origin, destination: problem.destination, ...option, ...comparison };
    return [{ plan, score: (comparison.before - comparison.after) * problem.trips - 4 * option.span.length }];
  }).sort((a,b) => b.score - a.score);
  const candidate = plans[0];
  return candidate && candidate.score > 0 ? { name: 'build crossing', target: candidate.plan.bank, crossing: candidate.plan } : undefined;
}

export function finishCrossing(world: World, bot: Bot, plan: CrossingPlan | undefined): void {
  if (!plan || !botHasSkill(bot, 'builder') || plan.home !== homeId(world, bot) ||
      tileIndex(bot.position.x, bot.position.y) !== plan.bank || !walkable(world, plan.farBank) ||
      plan.span.some(index => world.tiles[index].ground !== 'river')) return;
  const cost = plan.span.length + 1;
  const pantry = botPantry(world, bot);
  const measured = compareCrossing(world, plan);
  if (!measured || measured.before - measured.after < 6 || pantry.wood < cost || pantry.food < foodTarget(world, bot, 1)) return;
  pantry.wood -= cost;
  for (const index of plan.span) world.tiles[index].ground = 'bridge';
  clearRouteCache(world);
  forgetRiverbanks(world);
  const discovery = { ...measured, wood: cost, bank: tilePoint(plan.bank), farBank: tilePoint(plan.farBank) };
  (world.crossingDiscoveries ??= {})[bot.id] = discovery;
  delete world.deliveryDetours?.[plan.home];
  feelProud(bot, 16);
  addBotHistory(world, bot.id, `Invented a crossing. It cuts the delivery route from ${measured.before} to ${measured.after} steps for ${cost} wood.`);
}
