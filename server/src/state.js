/**
 * Game state + the rules for who may change what.
 *
 * The server owns the truth. Clients *ask* for changes by sending events; the server checks
 * permissions, validates every field, applies the change, then sends each person a view of the
 * state filtered to what they're allowed to see (players never receive hidden / fogged tokens).
 */

export const CONDITION_KEYS = [
  'poisoned', 'stunned', 'prone', 'blessed', 'burning', 'frozen', 'restrained', 'invisible', 'charmed', 'dead',
];

const MAX_TOKENS = 200;
const MAX_COORD = 500;
const MAX_BARS = 12;
const MAX_FOG_CELLS_PER_EVENT = 10000;
const BAD = Symbol('bad');

export function defaultState() {
  return { version: 1, map: { cols: 24, rows: 16 }, tokens: [], fog: { revealed: [] }, nextTokenId: 1 };
}

const cellKey = (col, row) => `${Math.floor(col)},${Math.floor(row)}`;

/** Can this member see this token? GM sees all. Players see their own, plus visible tokens in revealed fog. */
export function canSee(state, token, member) {
  if (member.role === 'gm') return true;
  if (token.assignedTo === member.userId) return true;
  if (token.hidden) return false;
  return state.fog.revealed.includes(cellKey(token.col, token.row));
}

/** The version of the state a given member is allowed to receive. */
export function viewFor(state, member) {
  if (member.role === 'gm') return state;
  return { ...state, tokens: state.tokens.filter((t) => canSee(state, t, member)) };
}

// ---------- validation ----------

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);

export function sanitizeImage(v) {
  if (typeof v !== 'string' || v.length > 600_000) return BAD;
  if (v.length <= 2048 && /^https:\/\/[^\s"'()<>\\]+$/i.test(v)) return v;
  if (/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) return v;
  return BAD;
}

function makeValidators(ctx) {
  const coord = (v) => (finite(v) && v >= 0 && v <= MAX_COORD ? v : BAD);
  return {
    name: (v) => (typeof v === 'string' && v.trim().length >= 1 && v.length <= 40 ? v.trim() : BAD),
    color: (v) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : BAD),
    image: (v) => (v === null ? null : sanitizeImage(v)),
    col: coord,
    row: coord,
    size: (v) => (finite(v) && v >= 0.5 && v <= 4 ? v : BAD),
    rot: (v) => (finite(v) ? Math.round((((v % 360) + 360) % 360) * 100) / 100 : BAD),
    flipH: (v) => (typeof v === 'boolean' ? v : BAD),
    flipV: (v) => (typeof v === 'boolean' ? v : BAD),
    opacity: (v) => (finite(v) && v >= 0 && v <= 100 ? Math.round(v) : BAD),
    hidden: (v) => (typeof v === 'boolean' ? v : BAD),
    assignedTo: (v) => (v === null ? null : Number.isInteger(v) && ctx.isMember(v) ? v : BAD),
    bars: (v) => {
      if (!Array.isArray(v) || v.length > MAX_BARS) return BAD;
      const out = [];
      for (const b of v) {
        if (!isPlainObject(b) || typeof b.label !== 'string') return BAD;
        if (!finite(b.value) || !finite(b.max) || Math.abs(b.value) > 1e9 || Math.abs(b.max) > 1e9) return BAD;
        out.push({ label: b.label.slice(0, 24), value: b.value, max: b.max });
      }
      return out;
    },
    conditions: (v) => {
      if (!Array.isArray(v) || v.length > CONDITION_KEYS.length) return BAD;
      if (!v.every((k) => CONDITION_KEYS.includes(k))) return BAD;
      return [...new Set(v)];
    },
  };
}

/** Fields only the GM may change, and fields a player may change on a token assigned to them. */
const GM_ONLY_FIELDS = new Set(['image', 'color', 'size', 'opacity', 'hidden', 'assignedTo', 'col', 'row']);
const PLAYER_FIELDS = new Set(['name', 'bars', 'conditions', 'rot', 'flipH', 'flipV']);

function sanitizeFields(input, ctx) {
  const validators = makeValidators(ctx);
  const clean = {};
  for (const [key, value] of Object.entries(input)) {
    if (!(key in validators)) return { error: `Unknown field "${key}".` };
    const result = validators[key](value);
    if (result === BAD) return { error: `Invalid value for "${key}".` };
    clean[key] = result;
  }
  return { clean };
}

function tokenDefaults() {
  return {
    name: 'Token', color: '#8893b8', image: null, col: 0, row: 0, size: 1, rot: 0,
    flipH: false, flipV: false, opacity: 0, hidden: false, assignedTo: null, bars: [], conditions: [],
  };
}

const ok = () => ({ ok: true });
const fail = (error, code = 'invalid') => ({ ok: false, error, code });
const forbidden = (msg = 'You are not allowed to do that.') => fail(msg, 'forbidden');

/**
 * Apply one client event to the state (mutating it). ctx = { role, userId, isMember(userId) }.
 * Nothing is mutated unless the whole event validates.
 */
export function applyEvent(state, ev, ctx) {
  if (!isPlainObject(ev) || typeof ev.type !== 'string') return fail('Malformed event.');
  const gm = ctx.role === 'gm';
  const member = { role: ctx.role, userId: ctx.userId };

  // Players treat tokens they can't see as nonexistent, so IDs can't be probed.
  const find = (id) => {
    const t = Number.isInteger(id) ? state.tokens.find((x) => x.id === id) : undefined;
    return t && canSee(state, t, member) ? t : undefined;
  };

  switch (ev.type) {
    case 'token.add': {
      if (!gm) return forbidden('Only the GM can add tokens.');
      if (state.tokens.length >= MAX_TOKENS) return fail('Token limit reached.');
      if (!isPlainObject(ev.token)) return fail('Missing token.');
      const r = sanitizeFields(ev.token, ctx);
      if (r.error) return fail(r.error);
      state.tokens.push({ id: state.nextTokenId++, ...tokenDefaults(), ...r.clean });
      return ok();
    }

    case 'token.delete': {
      if (!gm) return forbidden('Only the GM can delete tokens.');
      const t = find(ev.id);
      if (!t) return fail('No such token.');
      state.tokens = state.tokens.filter((x) => x !== t);
      return ok();
    }

    case 'token.move': {
      const t = find(ev.id);
      if (!t) return fail('No such token.');
      if (!gm && t.assignedTo !== ctx.userId) return forbidden('You can only move your own token.');
      const r = sanitizeFields({ col: ev.col, row: ev.row }, ctx);
      if (r.error) return fail(r.error);
      Object.assign(t, r.clean);
      return ok();
    }

    case 'token.update': {
      const t = find(ev.id);
      if (!t) return fail('No such token.');
      if (!isPlainObject(ev.patch) || Object.keys(ev.patch).length === 0) return fail('Nothing to update.');
      for (const key of Object.keys(ev.patch)) {
        if (GM_ONLY_FIELDS.has(key)) {
          if (!gm) return forbidden(`Only the GM can change "${key}".`);
        } else if (PLAYER_FIELDS.has(key)) {
          if (!gm && t.assignedTo !== ctx.userId) return forbidden('You can only edit your own token.');
        } else return fail(`Unknown field "${key}".`);
      }
      const r = sanitizeFields(ev.patch, ctx);
      if (r.error) return fail(r.error);
      Object.assign(t, r.clean);
      return ok();
    }

    case 'fog.set': {
      if (!gm) return forbidden('Only the GM can change fog of war.');
      if (typeof ev.revealed !== 'boolean') return fail('Missing "revealed" flag.');
      if (!Array.isArray(ev.cells) || ev.cells.length > MAX_FOG_CELLS_PER_EVENT) return fail('Bad cell list.');
      const keys = [];
      for (const cell of ev.cells) {
        if (!Array.isArray(cell) || !Number.isInteger(cell[0]) || !Number.isInteger(cell[1])) return fail('Bad cell.');
        if (cell[0] < 0 || cell[1] < 0 || cell[0] >= state.map.cols || cell[1] >= state.map.rows) return fail('Cell is outside the map.');
        keys.push(`${cell[0]},${cell[1]}`);
      }
      const set = new Set(state.fog.revealed);
      for (const k of keys) (ev.revealed ? set.add(k) : set.delete(k));
      state.fog.revealed = [...set];
      return ok();
    }

    case 'fog.all': {
      if (!gm) return forbidden('Only the GM can change fog of war.');
      if (typeof ev.revealed !== 'boolean') return fail('Missing "revealed" flag.');
      const all = [];
      if (ev.revealed) for (let c = 0; c < state.map.cols; c++) for (let r = 0; r < state.map.rows; r++) all.push(`${c},${r}`);
      state.fog.revealed = all;
      return ok();
    }

    case 'map.resize': {
      if (!gm) return forbidden('Only the GM can resize the map.');
      const valid = (n) => Number.isInteger(n) && n >= 4 && n <= 80;
      if (!valid(ev.cols) || !valid(ev.rows)) return fail('Map must be between 4 and 80 cells each way.');
      state.map = { cols: ev.cols, rows: ev.rows };
      state.fog.revealed = state.fog.revealed.filter((k) => {
        const [c, r] = k.split(',').map(Number);
        return c < ev.cols && r < ev.rows;
      });
      return ok();
    }

    default:
      return fail(`Unknown event "${ev.type}".`);
  }
}
