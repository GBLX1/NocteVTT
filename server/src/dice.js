import crypto from 'node:crypto';

/**
 * Server-side dice. Same expression language as the in-browser roller:
 *   NdM dice, numbers, + - * /, parentheses, round(...), and (Token:Bar) references.
 * Rolls use crypto.randomInt, and run on the server so players can't fake results.
 */
export const DICE_LIMITS = Object.freeze({ maxExprLength: 200, maxDiceCount: 200, maxSides: 100000, maxTotalDice: 2000 });

export class DiceError extends Error {}

function tokenize(expr) {
  const clean = expr.replace(/\s+/g, '');
  if (!clean) throw new DiceError('Nothing to roll.');
  const re = /round|\d*d\d+|\d+(?:\.\d+)?|[+\-*/()]/iy;
  const tokens = [];
  let idx = 0;
  while (idx < clean.length) {
    re.lastIndex = idx;
    const m = re.exec(clean);
    if (!m) throw new DiceError(`Unexpected "${clean[idx]}" in roll.`);
    idx = re.lastIndex;
    const tok = m[0];
    if (/^round$/i.test(tok)) tokens.push({ type: 'round' });
    else if (/^\d*d\d+$/i.test(tok)) {
      const [, n, sides] = /^(\d*)d(\d+)$/i.exec(tok);
      tokens.push({ type: 'dice', n: parseInt(n || '1', 10), sides: parseInt(sides, 10) });
    } else if (tok === '(') tokens.push({ type: 'lparen' });
    else if (tok === ')') tokens.push({ type: 'rparen' });
    else if (/^[+\-*/]$/.test(tok)) tokens.push({ type: 'op', value: tok });
    else tokens.push({ type: 'num', value: parseFloat(tok) });
  }
  return tokens;
}

function parse(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const isOp = (...ops) => peek()?.type === 'op' && ops.includes(peek().value);

  function expr() {
    let node = term();
    while (isOp('+', '-')) node = { type: 'bin', op: next().value, l: node, r: term() };
    return node;
  }
  function term() {
    let node = factor();
    while (isOp('*', '/')) node = { type: 'bin', op: next().value, l: node, r: factor() };
    return node;
  }
  function closeParen() {
    if (peek()?.type !== 'rparen') throw new DiceError('Missing closing ")".');
    next();
  }
  function factor() {
    const tok = peek();
    if (!tok) throw new DiceError('Roll ends too early.');
    if (isOp('-')) { next(); return { type: 'neg', v: factor() }; }
    if (tok.type === 'round') {
      next();
      if (peek()?.type !== 'lparen') throw new DiceError('Use round(...) with parentheses.');
      next();
      const inner = expr();
      closeParen();
      return { type: 'round', v: inner };
    }
    if (tok.type === 'lparen') { next(); const inner = expr(); closeParen(); return inner; }
    if (tok.type === 'dice') {
      next();
      if (tok.n < 1 || tok.n > DICE_LIMITS.maxDiceCount) throw new DiceError(`Roll between 1 and ${DICE_LIMITS.maxDiceCount} dice at a time.`);
      if (tok.sides < 1 || tok.sides > DICE_LIMITS.maxSides) throw new DiceError(`Dice need between 1 and ${DICE_LIMITS.maxSides} sides.`);
      return { type: 'dice', n: tok.n, sides: tok.sides };
    }
    if (tok.type === 'num') { next(); return { type: 'num', v: tok.value }; }
    throw new DiceError('Unexpected symbol in roll.');
  }

  const root = expr();
  if (pos !== tokens.length) throw new DiceError('Unexpected extra input in roll.');
  return root;
}

function evaluate(node, budget) {
  switch (node.type) {
    case 'num': return { value: node.v, text: String(node.v) };
    case 'dice': {
      budget.dice += node.n;
      if (budget.dice > DICE_LIMITS.maxTotalDice) throw new DiceError('Too many dice in one roll.');
      const rolls = Array.from({ length: node.n }, () => crypto.randomInt(1, node.sides + 1));
      return { value: rolls.reduce((a, b) => a + b, 0), text: `${node.n}d${node.sides}(${rolls.join(',')})` };
    }
    case 'neg': { const x = evaluate(node.v, budget); return { value: -x.value, text: `-${x.text}` }; }
    case 'round': { const x = evaluate(node.v, budget); return { value: Math.round(x.value), text: `round(${x.text})` }; }
    case 'bin': {
      const l = evaluate(node.l, budget);
      const r = evaluate(node.r, budget);
      let value;
      if (node.op === '+') value = l.value + r.value;
      else if (node.op === '-') value = l.value - r.value;
      else if (node.op === '*') value = l.value * r.value;
      else {
        if (r.value === 0) throw new DiceError('Cannot divide by zero.');
        value = l.value / r.value;
      }
      return { value, text: `${l.text} ${node.op} ${r.text}` };
    }
    default: throw new DiceError('Bad roll.');
  }
}

/** Replace (TokenName:BarName) with that bar's current value, using only tokens the roller may see. */
export function resolveBarRefs(expr, tokens) {
  return expr.replace(/\(([^():]+):([^()]+)\)/g, (_, tName, bName) => {
    const token = tokens.find((t) => t.name.toLowerCase() === tName.trim().toLowerCase());
    if (!token) throw new DiceError(`No token named "${tName.trim()}".`);
    const bar = token.bars.find((b) => b.label.toLowerCase() === bName.trim().toLowerCase());
    if (!bar) throw new DiceError(`${token.name} has no bar called "${bName.trim()}".`);
    const v = Math.round(bar.value);
    return v < 0 ? `(0-${-v})` : String(v);
  });
}

/** Returns { total, breakdown }. Throws DiceError with a human-readable message on any problem. */
export function rollExpression(expr, { tokens = [] } = {}) {
  if (typeof expr !== 'string') throw new DiceError('Nothing to roll.');
  if (expr.length > DICE_LIMITS.maxExprLength) throw new DiceError('That roll is too long.');
  const resolved = resolveBarRefs(expr, tokens);
  const ast = parse(tokenize(resolved));
  const { value, text } = evaluate(ast, { dice: 0 });
  if (!Number.isFinite(value)) throw new DiceError('That result is too large.');
  return { total: Math.round(value * 1000) / 1000, breakdown: text };
}
