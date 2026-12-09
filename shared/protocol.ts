export const worldSize = 40;
export const tileSize = 16;
export const specialistSkills = ["farmer", "builder", "lumberjack", "fisher", "toolmaker"] as const;
export const skills = [...specialistSkills, "gatherer"] as const;
export const startingRoles = ["farmer", "builder", "lumberjack", "fisher", "gatherer"] as const;
export const startingSpecialistSkills = ["farmer", "builder", "lumberjack", "fisher"] as const;
export type SpecialistSkill = (typeof specialistSkills)[number];
export type Skill = (typeof skills)[number];
export type StartingRole = (typeof startingRoles)[number];
export type StartingSpecialistSkill = (typeof startingSpecialistSkills)[number];
export type Sex = "male" | "female";
export type StarterBotInput = {
  name?: string;
  sex: Sex;
  skill: StartingRole;
  additionalSkills?: StartingSpecialistSkill[];
};
export type EcosystemSetup = {
  name?: string;
  bots: StarterBotInput[];
};
export type BotBirth = {
  parents: [{ id: string; name: string }, { id: string; name: string }];
  inheritedSkills: SpecialistSkill[];
};

export function isSpecialistSkill(value: unknown): value is SpecialistSkill {
  return specialistSkills.some(skill => skill === value);
}
export type Point = { x: number; y: number };
export type Ground = "grass" | "river" | "path" | "bridge";
export type HouseholdFoodPlan = { kind: "river" | "farm" | "forage"; reason: string };
export type ToolKind = "rod" | "plough";
export const skillArt = (skill: Skill) => skill === "fisher" ? "gatherer" : skill === "toolmaker" ? "builder" : skill;
export type CrossingDiscovery = { bank: Point; farBank: Point; before: number; after: number; wood: number };
export type Stock = { food: number; wood: number; compost: number };
export type Tile = {
  ground: Ground;
  tree?: number;
  berries?: number;
  field?: { fertility: number; readyAt?: number; plantedFertility?: number; fallowSince?: number; home?: number };
  building?: "hall" | "shelter" | "school" | "workshop";
};
export type Movement = { path: Point[]; startedAt: number; stepMs: number };
export type Personality = { curiosity: number; friendliness: number; empathy?: number };
export type BotBubble = { kind: "thought" | "speech"; text: string; at: number; until: number };
export type BotWorkEffect = {
  kind: "compost" | "berries" | "harvest" | "wood" | "fish";
  target: Point;
  text: string;
  at: number;
  until: number;
};
export type Decision = "scouting" | "food" | "shelter" | "pairing" | "sharing" | "claim" | "social" | "search" | "bait";
export type DecisionLesson = { decision: Decision; choice: string; result: string; reward: number; before: number; after: number };
export type GoalKind = "discovery" | "company" | "craft";
export type BotGrowth = {
  personality: Personality;
  confidence: number; frustration: number;
  trust: { name: string; value: number }[];
  experience: Partial<Record<SpecialistSkill, number>>;
  lessons: DecisionLesson[];
  home?: Point;
  respect?: number;
  greed?: number;
  pride?: number;
  goal?: { kind: GoalKind; progress: number; target: number };
  workSpeed?: Partial<Record<SpecialistSkill, number>>;
};
export type CompostLesson = {
  field: Point;
  harvestedAt: number;
  fertilityBefore: number;
  foodWithoutCompost: number;
  foodWithCompost: number;
  compostCost: number;
  soilRecoveryCredit?: number;
  reward: number;
  scoreBefore: number;
  scoreAfter: number;
};
export type CompostLearningView = {
  healthyScore: number;
  depletedScore: number;
  pending: { field: Point; fertilityBefore: number; score: number; harvestAt: number }[];
  lastLesson?: CompostLesson;
};
export type BotView = {
  id: string; name: string; skill: Skill; position: Point; movement?: Movement;
  task: string; food: number; wood: number; missedMeals: number;
  sex: Sex; lifeStage: "child" | "adult";
  additionalSkills?: SpecialistSkill[];
  birth?: BotBirth;
  bubble?: BotBubble;
  workEffect?: BotWorkEffect;
  nextMealAt?: number;
  crossingDiscovery?: CrossingDiscovery;
  foodDecision?: string;
  household?: { stock: Stock; residents: number; partner?: string; coins?: number; bait?: number; tools?: Record<ToolKind, number>; workshop?: Point; orders?: string[]; foodPlan?: HouseholdFoodPlan };
  growth?: BotGrowth;
  compostLearning?: CompostLearningView;
};
export type HistoryEntry = { id: number; botId: string; time: number; text: string };
export type WorldView = {
  id: string; time: number; serverTime: number; revision: number; tiles: Tile[];
  stock: Stock; bots: BotView[]; history: HistoryEntry[];
  market?: { treasury: number; food: number; school?: Point };
  housing: { beds: number; populationLimit: number };
};
export type BotPatch = Partial<BotView> & { id: string; cleared?: (keyof BotView)[] };
export type WorldUpdate = Omit<WorldView, "id" | "tiles" | "bots"> & {
  tiles: [number, Tile][];
  bots?: BotView[];
  botChanges?: BotPatch[];
  removedBotIds?: string[];
  botOrder?: string[];
  historyReset?: boolean;
};
export type WorldMessage =
  | { type: "snapshot"; world: WorldView }
  | { type: "update"; world: WorldUpdate; baseRevision: number }
  | { type: "keepalive"; serverTime: number };

/** Reconstructs a full WorldView snapshot from a sparse tile/bot/history delta update. */
export function applyWorldUpdate(current: WorldView, update: WorldUpdate): WorldView {
  const tiles = update.tiles.length ? [...current.tiles] : current.tiles;
  for (const [index, tile] of update.tiles) tiles[index] = tile;

  let bots: BotView[];
  if (update.bots !== undefined) {
    bots = update.bots;
  } else if (update.botChanges?.length || update.removedBotIds?.length || update.botOrder) {
    const byId = new Map(current.bots.map(bot => [bot.id, bot]));
    for (const id of update.removedBotIds ?? []) byId.delete(id);
    for (const patch of update.botChanges ?? []) {
      const merged: Record<string, unknown> = { ...(byId.get(patch.id) ?? {}), ...patch };
      delete merged.cleared;
      for (const key of patch.cleared ?? []) delete merged[key];
      byId.set(patch.id, merged as BotView);
    }
    if (update.botOrder) {
      bots = update.botOrder.flatMap(id => {
        const bot = byId.get(id);
        return bot ? [bot] : [];
      });
    } else {
      const orderedIds = current.bots.map(bot => bot.id).filter(id => byId.has(id));
      for (const id of byId.keys()) if (!orderedIds.includes(id)) orderedIds.push(id);
      bots = orderedIds.map(id => byId.get(id)!);
    }
  } else {
    bots = current.bots;
  }

  let history: HistoryEntry[];
  if (update.historyReset || !current.history.length) {
    history = update.history;
  } else if (update.history.length) {
    const lastId = current.history.at(-1)!.id;
    const added = update.history.filter(entry => entry.id > lastId);
    history = added.length ? [...current.history, ...added].slice(-35) : current.history;
  } else {
    history = current.history;
  }

  return {
    id: current.id,
    time: update.time,
    serverTime: update.serverTime,
    revision: update.revision,
    stock: update.stock,
    market: update.market,
    housing: update.housing,
    tiles,
    bots,
    history,
  };
}

export type WorldOwner = { username: string; worldId: string; worldName?: string };
export type SessionOwner = { username: string; worldId: string | null; worldName?: string };
export type AtlasWorld = { id: string; name: string; owner?: string; population?: number; day?: number };
export type AtlasPage = { worlds: AtlasWorld[]; page: number; limit: number; total: number; totalPages: number };
