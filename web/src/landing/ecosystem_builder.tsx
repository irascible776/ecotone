import { useState, type FormEvent } from 'react';
import {
  skillArt, startingRoles, startingSpecialistSkills,
  type Sex, type StarterBotInput, type StartingRole, type StartingSpecialistSkill, type WorldOwner,
} from '../../../shared/protocol.js';
import { worldLink } from '../connection/accounts.js';

type BotDraft = {
  name: string;
  sex: Sex;
  skill: StartingRole;
  additionalSkills: StartingSpecialistSkill[];
};

const starterPresets: BotDraft[] = [
  { name: 'Rowan', sex: 'female', skill: 'lumberjack', additionalSkills: [] },
  { name: 'Mina', sex: 'female', skill: 'farmer', additionalSkills: [] },
  { name: 'Tej', sex: 'male', skill: 'builder', additionalSkills: [] },
  { name: 'Ira', sex: 'male', skill: 'gatherer', additionalSkills: ['farmer'] },
  { name: 'Soren', sex: 'male', skill: 'fisher', additionalSkills: [] },
  { name: 'Lia', sex: 'female', skill: 'gatherer', additionalSkills: ['builder'] },
];

export function EcosystemBuilder({ username, initialOpen = false, onCreated }: {
  username: string;
  initialOpen?: boolean;
  onCreated?: (owner: WorldOwner) => void;
}) {
  const [opened, setOpened] = useState(initialOpen);
  const [colonyName, setColonyName] = useState(`${username}’s colony`);
  const [botCount, setBotCount] = useState(4);
  const [bots, setBots] = useState<BotDraft[]>(() => starterPresets.map(bot => ({ ...bot, additionalSkills: [...bot.additionalSkills] })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function updateBot(index: number, patch: Partial<BotDraft>) {
    setBots(current => current.map((bot, idx) => idx === index ? { ...bot, ...patch } : bot));
  }

  function changeRole(index: number, skill: StartingRole) {
    setBots(current => current.map((bot, idx) => idx === index ? {
      ...bot,
      skill,
      additionalSkills: bot.additionalSkills.filter(extra => extra !== skill),
    } : bot));
  }

  function toggleExtraSkill(index: number, skill: StartingSpecialistSkill, checked: boolean) {
    setBots(current => current.map((bot, idx) => idx === index ? {
      ...bot,
      additionalSkills: checked
        ? startingSpecialistSkills.filter(item => item === skill || bot.additionalSkills.includes(item))
        : bot.additionalSkills.filter(item => item !== skill),
    } : bot));
  }

  async function launch(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    const payload: { name?: string; bots: StarterBotInput[] } = {
      ...(colonyName.trim() ? { name: colonyName.trim() } : {}),
      bots: bots.slice(0, botCount).map(bot => ({
        ...(bot.name.trim() ? { name: bot.name.trim() } : {}),
        sex: bot.sex,
        skill: bot.skill,
        ...(bot.additionalSkills.length ? { additionalSkills: bot.additionalSkills } : {}),
      })),
    };
    try {
      const response = await fetch('/api/worlds', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        setError(response.status === 409 ? 'You already have an ecosystem.' :
          response.status === 429 ? 'Try again in a minute.' :
          response.status === 400 ? 'Check your ecosystem name and colonist settings.' :
          'Could not create the ecosystem right now.');
        return;
      }
      const result = await response.json() as { owner: WorldOwner };
      onCreated?.(result.owner);
      location.assign(worldLink(result.owner.worldId));
    } catch {
      setError('Could not reach the server to launch your ecosystem.');
    } finally {
      setBusy(false);
    }
  }

  if (!opened) {
    return <div className="builder_intro">
      <div className="panel_head">
        <span className="status_tag">Signed in as {username} · No ecosystem yet</span>
        <h2>Ready to found your ecosystem</h2>
        <p className="muted_copy">
          Set your starting colonists’ count, gender, primary roles, and initial skills. Everything else—personalities, trust, compost learning, and households—develops on its own.
        </p>
      </div>
      <button type="button" className="btn_primary full_width" onClick={() => setOpened(true)}>
        + Create Ecosystem
      </button>
    </div>;
  }

  return <form className="builder_form" onSubmit={event => void launch(event)}>
    <div className="panel_head builder_head">
      <div>
        <h2>Configure Starting Colonists</h2>
        <p className="muted_copy">Manual setup choices only · In-game traits &amp; habits evolve autonomously</p>
      </div>
      <span className="amber_pill">{botCount} bots</span>
    </div>

    <div className="builder_meta">
      <label className="field_group">
        <span>Ecosystem name</span>
        <input type="text" maxLength={40} value={colonyName} onChange={event => setColonyName(event.target.value)} placeholder={`${username}’s colony`} />
      </label>
      <label className="field_group">
        <span>Starting colonists ({botCount})</span>
        <div className="range_row">
          <input type="range" min={2} max={6} value={botCount} onChange={event => setBotCount(Number(event.target.value))} />
          <strong>{botCount}</strong>
        </div>
        <small className="muted_copy">
          {botCount > 4 ? `Town hall expands to ${botCount} starter beds` : 'Town hall starts with 4 beds'}
        </small>
      </label>
    </div>

    <div className="bot_roster">
      {bots.slice(0, botCount).map((bot, index) => <div className="roster_row" key={index}>
        <div className="roster_main">
          <img src={'/sprites/' + skillArt(bot.skill) + '_0.png'} alt="" />
          <input type="text" maxLength={24} value={bot.name} aria-label={`Colonist ${index + 1} name`}
            onChange={event => updateBot(index, { name: event.target.value })} />
          <select aria-label={`Colonist ${index + 1} gender`} value={bot.sex}
            onChange={event => updateBot(index, { sex: event.target.value as Sex })}>
            <option value="female">female</option>
            <option value="male">male</option>
          </select>
          <select aria-label={`Colonist ${index + 1} primary role`} value={bot.skill}
            onChange={event => changeRole(index, event.target.value as StartingRole)}>
            {startingRoles.map(role => <option key={role} value={role}>{role}</option>)}
          </select>
        </div>
        <div className="roster_extras">
          <span>Extra skills:</span>
          {startingSpecialistSkills.filter(skill => skill !== bot.skill).map(skill =>
            <label key={skill}>
              <input type="checkbox" checked={bot.additionalSkills.includes(skill)}
                onChange={event => toggleExtraSkill(index, skill, event.target.checked)} />
              <span>{skill}</span>
            </label>
          )}
        </div>
      </div>)}
    </div>

    <p className="landing_note">
      <strong>Left to autonomous simulation:</strong> Curiosity, friendliness, empathy, compost weights, mentoring XP, pairings, and household plans develop organically after launch.
    </p>

    <div className="builder_actions">
      <button type="submit" className="btn_primary flex_grow" disabled={busy}>
        {busy ? 'Creating ecosystem…' : 'Launch Ecosystem →'}
      </button>
      <button type="button" className="btn_secondary" disabled={busy} onClick={() => setOpened(false)}>Back</button>
    </div>
    {error && <p className="form_error" role="alert">{error}</p>}
  </form>;
}

