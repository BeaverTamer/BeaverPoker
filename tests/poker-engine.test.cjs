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
    ].join('\n'),
    community: { cards: [
      'Ace of clubs', '10 of spades', '9 of spades', '6 of spades', '9 of clubs'
    ] }
  });
  assert.equal(context.pairedBoard, true);
  assert.equal(context.raiseAfterBet, true);
  assert.equal(context.raisers.length, 1);
});

test('all-in opponents are detected from live status and hand history', () => {
  const { engine } = loadEngine();
  const state = {
    history: 'The preflop\nAlice went all-in $5,000\nBob folded',
    opponents: [
      { id: '123', name: 'Alice', allIn: false, roleOrAction: 'Thinking' },
      { id: '456', name: 'Bob', folded: true, roleOrAction: 'Folded' },
      { id: '789', name: 'Carol', allIn: true, roleOrAction: 'All-In' }
    ]
  };
  const allIns = engine.getAllInOpponents(state);
  assert.deepEqual(Array.from(allIns, player => player.name), ['Alice', 'Carol']);
});

test('opponent action matching uses exact player names', () => {
  const { engine } = loadEngine();
  const state = {
    history: 'The flop\\nJoanne went all-in $5,000',
    opponents: [
      { name: 'Ann', allIn: false, roleOrAction: 'Thinking' },
      { name: 'Joanne', allIn: false, roleOrAction: 'Thinking' }
    ]
  };
  assert.equal(engine.inferOpponentAction(state.opponents[0], state), 'unknown');
  assert.equal(engine.inferOpponentAction(state.opponents[1], state), 'all-in');
});

test('all-in spot never falls through to an ordinary raise when price or controls are unverified', () => {
  const { engine } = loadEngine();
  const state = {
    history: 'Game current started\\nThe flop\\nAlice went all-in $5,000',
    self: { stack: 10000, cards: ['Ace of hearts', 'King of hearts'] },
    opponents: [{ name: 'Alice', allIn: false, roleOrAction: 'Thinking', folded: false }],
    community: { cards: ['10 of hearts', '2 of hearts', 'King of clubs'] },
    pot: 5000,
    potVerified: false,
    lateJoiners: []
  };
  const result = engine.advise(
    state, { category: 1, score: [1, 13, 14] },
    { outs: 0 }, 'Flop',
    { callAmount: 1000, hasCall: false, hasRaise: true, hasFold: true, hasCheck: false },
    null, false, null
  );
  assert.equal(result[0], 'WAIT');
  assert.match(result[1], /ordinary raise heuristics are disabled/i);
});

test('opponent observations are stored once per history event', () => {
  const { engine } = loadEngine();
  const state = {
    gameId: 'test-game-1',
    history: 'The river\nAlice raised $500',
    opponents: [{ id: '123', name: 'Alice', position: 'button' }]
  };
  engine.observeOpponentHistory(state);
  engine.observeOpponentHistory(state);
  const summary = engine.opponentDatabaseDetails();
  assert.equal(summary.opponents, 1);
  assert.equal(summary.actions, 1);
  assert.equal(summary.parsedEvents, 1);
});

test('opponent aggression history is sample-size smoothed', () => {
  const { engine: fresh } = loadEngine();
  const neutral = fresh.getOpponentTendencies({ id: '123' }, ['Ace of hearts', '10 of spades', '9 of spades']);
  assert.equal(neutral.aggression, 0.25);
  assert.equal(neutral.confidence, 0);

  const { engine: active } = loadEngine();
  const history = ['The flop', ...Array(40).fill('Alice raised $100')].join('\n');
  active.observeOpponentHistory({
    gameId: 'aggressive-sample',
    history,
    opponents: [{ id: '123', name: 'Alice' }]
  });
  const tendency = active.getOpponentTendencies(
    { id: '123', name: 'Alice' },
    ['Ace of hearts', '10 of spades', '9 of spades']
  );
  assert.ok(tendency.aggression > 0.55);
  assert.ok(tendency.confidence > 0.70);

  const { engine: smallSample } = loadEngine();
  smallSample.observeOpponentHistory({
    gameId: 'single-observation',
    history: 'The flop\nAlice raised $100',
    opponents: [{ id: '123', name: 'Alice' }]
  });
  const oneRead = smallSample.getOpponentTendencies(
    { id: '123', name: 'Alice' },
    ['Ace of hearts', '10 of spades', '9 of spades']
  );
  assert.ok(oneRead.aggression < 0.27, 'one raise should remain close to the neutral prior');
  assert.ok(oneRead.confidence < 0.07);
});

test('observed aggression widens bluff weight while tight history narrows it', () => {
  const board = ['Ace of hearts', '10 of spades', '9 of spades'];
  const strong = ['10 of clubs', '10 of diamonds'].map(card => card);
  const weak = ['2 of clubs', '3 of diamonds'].map(card => card);

  const { engine: neutralEngine } = loadEngine();
  const neutralRatio =
    neutralEngine.opponentHandWeight(weak, board, 'raise', {}, { id: '123', name: 'Alice' }) /
    neutralEngine.opponentHandWeight(strong, board, 'raise', {}, { id: '123', name: 'Alice' });

  const { engine: aggressiveEngine } = loadEngine();
  aggressiveEngine.observeOpponentHistory({
    gameId: 'aggressive-range',
    history: ['The flop', ...Array(40).fill('Alice raised $100')].join('\n'),
    opponents: [{ id: '123', name: 'Alice' }]
  });
  const aggressiveRatio =
    aggressiveEngine.opponentHandWeight(weak, board, 'raise', {}, { id: '123', name: 'Alice' }) /
    aggressiveEngine.opponentHandWeight(strong, board, 'raise', {}, { id: '123', name: 'Alice' });
  assert.ok(aggressiveRatio > neutralRatio);

  const { engine: tightEngine } = loadEngine();
  tightEngine.observeOpponentHistory({
    gameId: 'tight-range',
    history: ['The flop', ...Array(40).fill('Alice checked')].join('\n'),
    opponents: [{ id: '123', name: 'Alice' }]
  });
  const tightRatio =
    tightEngine.opponentHandWeight(weak, board, 'raise', {}, { id: '123', name: 'Alice' }) /
    tightEngine.opponentHandWeight(strong, board, 'raise', {}, { id: '123', name: 'Alice' });
  assert.ok(tightRatio < neutralRatio);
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


test('hand logger records complete history and deduplicated decision snapshots', () => {
  const { engine } = loadEngine();
  const base = {
    gameId: 'hand-log-001', street: 'flop', history: 'Game hand-log-001 started\\nThe flop\\nAlice bet $500',
    self: { id: '4447419', name: 'BeaverTamer', cards: ['Ace of hearts', 'King of hearts'], stack: 9500 },
    opponents: [{ id: '123', name: 'Alice', stack: 9000, position: 'button', roleOrAction: 'bet $500' }],
    community: { cards: ['Queen of hearts', '10 of hearts', '2 of clubs'] },
    pot: 1000, potVerified: true, turn: { status: 'YOUR TURN', source: 'test' },
    actions: { available: ['CALL $500', 'RAISE'], callAmount: 500, raiseTarget: 1500 }
  };
  const decision = { recommendation: { action: 'CALL', reason: 'Good draw', confidence: 'Medium' }, potOdds: 0.25, equity: { equity: 0.42, confidenceLow: 0.39, confidenceHigh: 0.45, simulations: 900, model: 'test' }, handDescription: 'Flush draw' };
  assert.equal(engine.recordHandSnapshot(base, decision), true);
  assert.equal(engine.recordHandSnapshot(base, decision), true);
  let details = engine.handLogDetails();
  assert.equal(details.hands, 1);
  assert.equal(details.snapshots, 1, 'unchanged observations should not duplicate');

  const next = { ...base, history: base.history + '\\nThe turn\\nAlice checked', street: 'turn', community: { cards: [...base.community.cards, '3 of spades'] } };
  engine.recordHandSnapshot(next, { ...decision, recommendation: { action: 'RAISE', reason: 'Improved equity', confidence: 'High' } });
  details = engine.handLogDetails();
  assert.equal(details.hands, 1, 'the same game ID updates one hand record');
  assert.equal(details.snapshots, 2);

  const stored = engine.loadHandLogDatabase();
  assert.equal(stored.hands[0].history, next.history);
  assert.deepEqual(Array.from(stored.hands[0].snapshots[0].holeCards), base.self.cards);
  assert.equal(stored.hands[0].snapshots[0].recommendation.action, 'CALL');
  assert.equal(stored.hands[0].snapshots[1].recommendation.action, 'RAISE');
});

test('hand logger ignores states without a game ID', () => {
  const { engine } = loadEngine();
  assert.equal(engine.recordHandSnapshot({ history: 'no active game' }, {}), false);
  assert.equal(engine.handLogDetails().hands, 0);
});
