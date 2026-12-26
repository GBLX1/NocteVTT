import test from 'node:test';
import assert from 'node:assert/strict';
import { DiceError, rollExpression } from '../src/dice.js';

test('basic arithmetic respects precedence and parentheses', () => {
  assert.equal(rollExpression('2+3*4').total, 14);
  assert.equal(rollExpression('(2+3)*4').total, 20);
  assert.equal(rollExpression('10-4-3').total, 3);
  assert.equal(rollExpression('-3+5').total, 2);
  assert.equal(rollExpression('  8 /  2 ').total, 4);
});

test('division gives decimals (3 places) and round() rounds', () => {
  assert.equal(rollExpression('10/3').total, 3.333);
  assert.equal(rollExpression('round(10/3)').total, 3);
  assert.equal(rollExpression('round(7/2)').total, 4);
});

test('dice stay in range and every face shows up', () => {
  const seen = new Set();
  for (let i = 0; i < 600; i++) {
    const { total } = rollExpression('1d6');
    assert.ok(total >= 1 && total <= 6);
    seen.add(total);
  }
  assert.equal(seen.size, 6);
});

test('stacked dice report each group in the breakdown', () => {
  const r = rollExpression('2d6+1d4+3');
  assert.match(r.breakdown, /^2d6\(\d,\d\) \+ 1d4\(\d\) \+ 3$/);
  assert.ok(r.total >= 6 && r.total <= 19);
});

test('bar references use current values, only from tokens passed in', () => {
  const tokens = [{ name: 'Knight', bars: [{ label: 'HP', value: 14, max: 20 }, { label: 'Debt', value: -3, max: 10 }] }];
  assert.equal(rollExpression('(Knight:HP)+1', { tokens }).total, 15);
  assert.equal(rollExpression('(knight:hp)*2', { tokens }).total, 28);
  assert.equal(rollExpression('2*(Knight:Debt)', { tokens }).total, -6); // negative values keep correct precedence
  assert.throws(() => rollExpression('(Goblin:HP)', { tokens }), /No token named "Goblin"/);
  assert.throws(() => rollExpression('(Knight:Mana)', { tokens }), /no bar called "Mana"/);
});

test('bad input is rejected with a DiceError, never a crash', () => {
  for (const bad of ['', '   ', 'banana', '2d', '1d6d6', '(1+2', '1+', 'round 5', '5/0', '1+*2', '2d6)']) {
    assert.throws(() => rollExpression(bad), DiceError, `expected "${bad}" to be rejected`);
  }
  assert.throws(() => rollExpression(42), DiceError);
  assert.throws(() => rollExpression(undefined), DiceError);
});

test('abuse limits: too many dice, huge dice, long input, giant results', () => {
  assert.throws(() => rollExpression('999d6'), /between 1 and 200 dice/);
  assert.throws(() => rollExpression('1d999999999'), /between 1 and 100000 sides/);
  assert.throws(() => rollExpression('0d6'), DiceError);
  assert.throws(() => rollExpression('1+'.repeat(150) + '1'), /too long/);
  assert.throws(() => rollExpression(Array(15).fill('200d6').join('+')), /Too many dice/);
  assert.throws(() => rollExpression('9'.repeat(200) + '*' + '9'.repeat(100)), DiceError);
});
