'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadEngine() {
  const values = new Map();
  const window = { __BEAVER_POKER_TEST_MODE__: true };
  const sandbox = {
    window,
    document: { body: null, addEventListener() {} },
    GM_getValue: (key, fallback) => values.has(key) ? values.get(key) : fallback,
    GM_setValue: (key, value) => values.set(key, value),
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Set,
    Map,
    Array,
    Object,
    RegExp,
    JSON
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'beaver-poker.user.js'), 'utf8');
  vm.runInNewContext(source, sandbox, { filename: 'beaver-poker.user.js' });
  assert.ok(window.__BEAVER_POKER_TEST_HOOKS__, 'test hooks should be exposed in test mode');
  return { engine: window.__BEAVER_POKER_TEST_HOOKS__, values };
}

test('card parsing and money parsing normalize common Torn formats', () => {
  const { engine } = loadEngine();
  assert.deepEqual({ ...engine.parseCard('Ace of spades') }, { rank: 14, suit: 'spades' });
  assert.deepEqual({ ...engine.parseCard('10 of hearts') }, { rank: 10, suit: 'hearts' });
  assert.equal(engine.money('$1.25M'), 1250000);
  assert.equal(engine.money('750K'), 750000);
  assert.equal(engine.money('not money'), null);
});

test('hand evaluator recognizes a straight flush and full house', () => {
  const { engine } = loadEngine();
  const royal = engine.evaluateHand(
    ['Ace of spades', 'King of spades'],
    ['Queen of spades', 'Jack of spades', '10 of spades', '2 of hearts', '3 of clubs']
  );
  assert.equal(royal.category, 8);

  const fullHouse = engine.evaluateHand(
    ['10 of clubs', '10 of diamonds'],
    ['Ace of clubs', '10 of spades', '9 of spades', '9 of clubs', '2 of hearts']
  );
  assert.equal(fullHouse.category, 6);
  assert.deepEqual(Array.from(fullHouse.score), [6, 10, 9]);
});

test('hand comparison uses kickers after category and made-hand ranks', () => {
  const { engine } = loadEngine();
  assert.ok(engine.compare([2, 14, 13, 8], [2, 14, 12, 8]) > 0);
  assert.equal(engine.compare([6, 10, 9], [6, 10, 9]), 0);
});

test('board texture identifies paired and monotone boards', () => {
  const { engine } = loadEngine();
  const paired = engine.analyzeBoardTexture([
    'Ace of spades', 'Ace of hearts', '7 of clubs', '4 of diamonds'
  ]);
  assert.equal(paired.paired, true);

  const monotone = engine.analyzeBoardTexture([
    'Ace of spades', 'Jack of spades', '7 of spades'
  ]);
  assert.equal(monotone.monotone, true);
});

test('pot odds require verified pot data and use the effective stack call', () => {
  const { engine } = loadEngine();
  const state = { potVerified: true, pot: 300, self: { stack: 1000 } };
  assert.equal(engine.calculatePotOdds(state, { callAmount: 100 }), 0.25);
  assert.equal(engine.calculatePotOdds(
    { ...state, potVerified: false },
    { callAmount: 100 }
  ), null);
  assert.equal(engine.calculatePotOdds(state, { callAmount: null }), null);
});

test('history parser extracts river raises and paired-board pressure', () => {
  const { engine } = loadEngine();
  const event = engine.parseHistoryActionLine('Stiek-A-Licious raised $93,031');
  assert.deepEqual(
    { name: event.name, action: event.action, amount: event.amount },
    { name: 'Stiek-A-Licious', action: 'raise', amount: 93031 }
  );

  const context = engine.getRiverAggressionContext({
    history: [
      'The preflop',
      'The flop',
      'The turn',
      'The river',
      'VideoLegend bet $200,000',
      'Stiek-A-Licious raised $93,031'
    ].join('\\n'),
    community: { cards: [
      'Ace of clubs', '10 of spades', '9 of spades', '6 of spades', '9 of clubs'
    ] }
  });
  assert.equal(context.pairedBoard, true);
  assert.equal(context.raiseAfterBet, true);
  assert.equal(context.raisers.length, 1);
});

test('opponent observations are stored once per history event', () => {
  const { engine } = loadEngine();
  const state = {
    gameId: 'test-game-1',
    history: 'The river\\nAlice raised $500',
    opponents: [{ id: '123', name: 'Alice', position: 'button' }]
  };
  engine.observeOpponentHistory(state);
  engine.observeOpponentHistory(state);
  const summary = engine.opponentDatabaseDetails();
  assert.equal(summary.opponents, 1);
  assert.equal(summary.actions, 1);
  assert.equal(summary.parsedEvents, 1);
});

test('opponent range weights remain positive and finite', () => {
  const { engine } = loadEngine();
  const board = ['Ace of hearts', '10 of spades', '9 of spades'];
  const strong = engine.opponentHandWeight(
    ['10 of clubs', '10 of diamonds'].map(card => engine.parseCard(card)),
    board.map(card => engine.parseCard(card)),
    'raise',
    {},
    { name: 'Opponent' }
  );
  const bluff = engine.opponentHandWeight(
    ['2 of clubs', '3 of diamonds'].map(card => engine.parseCard(card)),
    board.map(card => engine.parseCard(card)),
    'raise',
    {},
    { name: 'Opponent' }
  );
  assert.ok(Number.isFinite(strong) && strong > 0);
  assert.ok(Number.isFinite(bluff) && bluff > 0);
});
