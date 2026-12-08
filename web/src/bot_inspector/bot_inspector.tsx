import { useState } from "react";
import { skillArt, skills, specialistSkills, type BotGrowth, type BotView, type CompostLearningView, type Decision, type HistoryEntry, type Skill, type SpecialistSkill } from "../../../shared/protocol.js";

function formatGameTime(time: number) {
  const hours=Math.floor(time/60_000);
  return "Day "+(1+Math.floor(hours/24))+" · "+String(hours%24).padStart(2,"0")+":00";
}

function formatScore(score: number): string {
  return (score > 0 ? "+" : "") + score.toFixed(2);
}

const decisionNames: Record<Decision, string> = {
  scouting: "Explore or wait",
  food: "Farm or gather",
  shelter: "Build or wait",
  pairing: "Pair or wait",
  sharing: "Share or keep",
  claim: "Claim or yield",
  social: "Talk or wait",
  search: "Emergency search",
  bait: "Bait or plain fishing",
};

const goalTitles = { company: "Spend time with other bots", discovery: "Find useful places", craft: "Improve my craft" };

function BotGrowthDetails({ growth }: { growth: BotGrowth }) {
  return <section className="compost-learning" aria-label="Personality and learning">
    <h4>Personality and learning</h4>
    <dl className="learning-stats">
      <div><dt>Curiosity</dt><dd>{growth.personality.curiosity}/100</dd></div>
      <div><dt>Friendliness</dt><dd>{growth.personality.friendliness}/100</dd></div>
      <div><dt>Empathy</dt><dd>{growth.personality.empathy ?? 50}/100</dd></div>
      <div><dt>Pride</dt><dd>{growth.pride ?? 0}/100</dd></div>
      <div><dt>Confidence</dt><dd>{growth.confidence}/100</dd></div>
      <div><dt>Frustration</dt><dd>{growth.frustration}/100</dd></div>
      {growth.home && <div><dt>Home</dt><dd>Shelter ({growth.home.x}, {growth.home.y})</dd></div>}
      {growth.trust.map(({ name, value }) => <div key={name}><dt>Trust in {name}</dt><dd>{formatScore(value)}</dd></div>)}
      {specialistSkills.map(skill => growth.experience[skill] === undefined ? null :
        <div key={skill}><dt>{skill} XP</dt><dd>{growth.experience[skill]}{Boolean(growth.workSpeed?.[skill]) && <> · {growth.workSpeed?.[skill]}% less work time</>}</dd></div>)}
    </dl>
    {growth.goal && <p className="learning-note">Personal goal · {goalTitles[growth.goal.kind]} ({growth.goal.progress}/{growth.goal.target})</p>}
    {growth.lessons.map(lesson => <div className="learning-result" key={lesson.decision}>
      <strong>{decisionNames[lesson.decision]} · {lesson.choice}</strong>
      <p>{lesson.result}</p>
      <p>Reward {formatScore(lesson.reward)} · Score {formatScore(lesson.before)} → {formatScore(lesson.after)}</p>
    </div>)}
  </section>;
}

function CompostLearning({ learning }: { learning: CompostLearningView }) {
  const { pending, lastLesson } = learning;
  return <section className="compost-learning" aria-label="Compost learning">
    <h4>Compost learning</h4>
    <p className="learning-note">The score estimates the benefit of adding compost.</p>
    <dl className="learning-stats">
      <div><dt>Healthy soil</dt><dd>{formatScore(learning.healthyScore)}</dd></div>
      <div><dt>Depleted soil</dt><dd>{formatScore(learning.depletedScore)}</dd></div>
    </dl>
    {pending.map(({ field, fertilityBefore, score, harvestAt }) =>
      <div className="learning-result" key={field.x + "," + field.y}>
        <strong>Waiting for harvest</strong>
        <p>Field ({field.x}, {field.y}) · Fertility before compost {fertilityBefore}%</p>
        <p>Predicted benefit {formatScore(score)} · Ready {formatGameTime(harvestAt)}</p>
      </div>
    )}
    {lastLesson && <div className="learning-result">
      <strong>Last harvest lesson</strong>
      <p>Field ({lastLesson.field.x}, {lastLesson.field.y}) · {formatGameTime(lastLesson.harvestedAt)}</p>
      <p>Harvested {lastLesson.foodWithCompost} food. Expected {lastLesson.foodWithoutCompost} without compost.</p>
      {lastLesson.soilRecoveryCredit !== undefined && <p>Soil recovery credit {formatScore(lastLesson.soilRecoveryCredit)}.</p>}
      <p>Reward {formatScore(lastLesson.reward)} after a {lastLesson.compostCost.toFixed(2)} compost cost.</p>
      <p>Score at {lastLesson.fertilityBefore}% fertility <b>{formatScore(lastLesson.scoreBefore)} → {formatScore(lastLesson.scoreAfter)}</b></p>
    </div>}
    {!lastLesson && pending.length === 0 && <p className="learning-note">Learning starts after the first harvest with compost.</p>}
  </section>;
}

function BotSkills({ bot, worldId }: { bot: BotView; worldId: string }) {
  const [primarySkill, setPrimarySkill] = useState(bot.skill);
  const [additionalSkills, setAdditionalSkills] = useState(bot.additionalSkills ?? []);
  const [status, setStatus] = useState<"editing" | "saving" | "saved" | "error">("editing");
  const selectedSkills = specialistSkills.filter(skill => skill !== primarySkill && additionalSkills.includes(skill));
  const changed = primarySkill !== bot.skill || selectedSkills.join(",") !== (bot.additionalSkills ?? []).join(",");

  function toggleAdditionalSkill(skill: SpecialistSkill, checked: boolean) {
    setAdditionalSkills(current => checked ? [...current, skill] : current.filter(item => item !== skill));
    setStatus("editing");
  }

  async function saveSkills() {
    setStatus("saving");
    try {
      const response = await fetch("/api/worlds/" + encodeURIComponent(worldId) + "/bots/" + bot.id + "/skill", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ skill: primarySkill, additionalSkills: selectedSkills, requestId: crypto.randomUUID() }),
      });
      if (!response.ok) throw new Error();
      setStatus("saved");
    } catch {
      setStatus("error");
    }
  }

  return <form className="bot-skills" onSubmit={event => { event.preventDefault(); void saveSkills(); }}>
    <label className="skill">Primary skill
      <select value={primarySkill} disabled={status === "saving"} onChange={event => {
        setPrimarySkill(event.target.value as Skill);
        setStatus("editing");
      }}>
        {skills.filter(skill => skill !== "toolmaker" || bot.skill === "toolmaker" || bot.additionalSkills?.includes("toolmaker")).map(skill => <option key={skill}>{skill}</option>)}
      </select>
    </label>
    <fieldset disabled={status === "saving"}>
      <legend>Additional skills</legend>
      {specialistSkills.filter(skill => skill !== primarySkill && (skill !== "toolmaker" || bot.skill === "toolmaker" || bot.additionalSkills?.includes("toolmaker"))).map(skill =>
        <label key={skill}><input type="checkbox" checked={selectedSkills.includes(skill)}
          onChange={event => toggleAdditionalSkill(skill, event.target.checked)} /> {skill}</label>
      )}
    </fieldset>
    <button type="submit" className="secondary" disabled={!changed || status === "saving" || status === "saved"}>Save skills</button>
    {status === "error" && <p role="alert">Could not save the skills.</p>}
  </form>;
}

export function BotInspector({bots, selected, history, select, worldId, canEdit}: {
  bots: BotView[]; selected: string; history: HistoryEntry[]; select:(id:string)=>void; worldId: string; canEdit: boolean;
}) {
  const [entries,setEntries]=useState<HistoryEntry[]>();
  const [nextPage,setNextPage]=useState<number>();
  const [notice,setNotice]=useState("");
  const bot=bots.find(item=>item.id===selected);
  async function readHistory(before?: number) {
    if (!bot) return;
    setNotice("");
    try {
      const response=await fetch("/api/worlds/"+encodeURIComponent(worldId)+"/bots/"+bot.id+"/history"+(before?"?before="+before:""));
      if (!response.ok) throw new Error();
      const page=await response.json() as HistoryEntry[];
      setEntries(previous=>before?[...previous??[],...page]:page);
      setNextPage(page.length===40?page.at(-1)?.id:undefined);
    } catch {setNotice("Could not load history.");}
  }

  return <aside className="inspector" aria-label="Bot inspector">
    <h2>Organisms</h2>
    <div className="bot-list">{bots.map(item=>
      <button type="button" className="bot-choice" aria-pressed={item.id===selected} key={item.id} onClick={()=>select(item.id)}>
        <img src={"/sprites/"+skillArt(item.skill)+"_0.png"} alt="" />
        <span><strong>{item.name}</strong><small>{item.skill} · {item.sex}</small></span>
      </button>
    )}</div>
    {bot && <section className="bot-detail" aria-label={bot.name}>
      <h3>{bot.name}</h3>
      <p className="task" data-testid="bot-task">{bot.task}</p>
      {bot.bubble && <p className="learning-note">{bot.bubble.kind === "thought" ? "Thought" : "Said"} · {bot.bubble.text}</p>}
      <dl className="bot-stats identity">
        <div><dt>Sex and age</dt><dd className="capitalized">{bot.sex} · {bot.lifeStage}</dd></div>
        {bot.birth && <div><dt>Parents</dt><dd>{bot.birth.parents.map(parent => parent.name).join(" and ")}</dd></div>}
        {bot.birth && <div><dt>Inherited skills</dt><dd>{bot.birth.inheritedSkills.join(", ") || "Basic gathering"}</dd></div>}
        {!bot.birth && bot.lifeStage === "child" && <div><dt>Parents</dt><dd>Unrecorded</dd></div>}
        <div><dt>Home</dt><dd>{bot.growth?.home ? `Shelter (${bot.growth.home.x}, ${bot.growth.home.y})` : "Town hall"}</dd></div>
        {bot.household?.partner && <div><dt>Partner</dt><dd>{bot.household.partner}</dd></div>}
        {bot.household && <div><dt>Home supplies</dt><dd>{bot.household.stock.food} food · {bot.household.stock.wood} wood · {bot.household.stock.compost} compost</dd></div>}
        {bot.household?.coins !== undefined && <div><dt>Household wallet</dt><dd>{bot.household.coins} coins</dd></div>}
        {bot.household?.tools && <div><dt>Tools and bait</dt><dd>{bot.household.tools.rod} rods · {bot.household.tools.plough} ploughs · {bot.household.bait} bait</dd></div>}
        {bot.household?.workshop && <div><dt>Workshop</dt><dd>({bot.household.workshop.x}, {bot.household.workshop.y})</dd></div>}
        {Boolean(bot.household?.orders?.length) && <div><dt>Orders waiting</dt><dd>{bot.household?.orders?.join(", ")}</dd></div>}
        {bot.household?.foodPlan && <div><dt>Food strategy</dt><dd>{({ river: "Fishing", farm: "Farming", forage: "Foraging" })[bot.household.foodPlan.kind]} · {bot.household.foodPlan.reason}</dd></div>}
        {bot.foodDecision && <div><dt>Last food or tool choice</dt><dd>{bot.foodDecision}</dd></div>}
        {bot.nextMealAt !== undefined && <div><dt>Next meal</dt><dd>{formatGameTime(bot.nextMealAt)}</dd></div>}
        <div><dt>Carrying</dt><dd>{bot.food} food · {bot.wood} wood</dd></div>
      </dl>
      {canEdit ? <BotSkills key={bot.skill + "/" + (bot.additionalSkills ?? []).join(",")} bot={bot} worldId={worldId} /> :
        <p className="learning-note">Skills: {[bot.skill, ...(bot.additionalSkills ?? [])].join(", ")}</p>}
      {bot.crossingDiscovery && <section className="compost-learning"><h4>Invented a crossing</h4>
        <p>Delivery route: {bot.crossingDiscovery.before} → {bot.crossingDiscovery.after} steps. Cost: {bot.crossingDiscovery.wood} wood.</p></section>}
      {bot.compostLearning && <CompostLearning learning={bot.compostLearning} />}
      {bot.growth && <p className="learning-note">Respect {bot.growth.respect ?? 0} · Greed {bot.growth.greed ?? 0}</p>}
      {bot.growth && <BotGrowthDetails growth={bot.growth} />}
      <h4>{entries ? "Action history" : "Recent actions"}</h4>
      <ol className="history">{(entries??history.filter(entry=>entry.botId===bot.id).slice(-5).reverse()).map(entry=>
        <li key={entry.id}><small>{formatGameTime(entry.time)}</small>{entry.text}</li>
      )}</ol>
      {!entries && <button type="button" className="secondary" onClick={()=>void readHistory()}>View more</button>}
      {entries && nextPage && <button type="button" className="secondary" onClick={()=>void readHistory(nextPage)}>Load older actions</button>}
      {entries && <button type="button" className="secondary" onClick={()=>setEntries(undefined)}>Back to recent actions</button>}
      {notice && <p role="alert">{notice}</p>}
    </section>}
  </aside>;
}
