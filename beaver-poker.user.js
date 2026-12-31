
// ==UserScript==
// @name         Beaver Poker
// @namespace    RazersPoker
// @version      0.7.4
// @description  Unified read-only Torn Texas Hold'em reader and advisor
// @match        https://www.torn.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      tornproxy.thebeavertamer.workers.dev
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  if (window.__RAZERS_POKER_ASSISTANT_074) return;
  window.__RAZERS_POKER_ASSISTANT_074 = true;

  const VERSION = '0.7.4';
  const SELF_ID = '4447419';
  const SELF_NAME = 'BeaverTamer';
  const ROOT_SELECTOR = '.holdemWrapper___LdvNu';
  const PANEL_ID = 'razers-poker-assistant';
  const EQUITY_SIMULATIONS = 500;
  const WORKER_BASE_URL = 'https://tornproxy.thebeavertamer.workers.dev';
  const KEY_PUBLIC = 'razers_poker_public_key';
  let latestWorkerVersion = '';
  let updateCheckInFlight = false;
  let updateStatus = 'Not checked';

  const RANKS = {
    '2':2,'3':3,'4':4,'5':5,'6':6,'7':7,'8':8,
    '9':9,'10':10,jack:11,queen:12,king:13,ace:14
  };

  const NAMES = [
    '', '', 'Two', 'Three', 'Four', 'Five', 'Six',
    'Seven', 'Eight', 'Nine', 'Ten', 'Jack',
    'Queen', 'King', 'Ace'
  ];

  let lastSignature = '';
  let lastRoot = null;
  let observer = null;
  let queued = false;
  let detailsOpen = false;
  let latestState = null;

  const clean = value =>
    String(value || '').replace(/\s+/g, ' ').trim();

  function money(value) {
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : null;
    }

    const text = String(value ?? '')
      .replace(/[$,\s]/g, '')
      .toUpperCase();

    const match = text.match(/^(\d+(?:\.\d+)?)([KMB])?$/);
    if (!match) return null;

    const multiplier = {
      K:1000, M:1000000, B:1000000000
    }[match[2]] || 1;

    return Math.round(Number(match[1]) * multiplier);
  }

  function numberFromText(value) {
    const match = String(value || '').match(
      /\$?\s*([\d,]+(?:\.\d+)?\s*[KMB]?)/i
    );
    return match ? money(match[1]) : null;
  }

  function escapeHTML(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({
      '&':'&amp;', '<':'&lt;', '>':'&gt;',
      '"':'&quot;', "'":'&#39;'
    })[c]);
  }

  function getPublicKey() {
    return String(GM_getValue(KEY_PUBLIC, '') || '').trim();
  }

  function savePublicKey(value) {
    const key = String(value || '').trim();
    if (key && !/^[A-Za-z0-9]{16,32}$/.test(key)) {
      throw new Error('The Torn Public Key must be 16–32 letters or numbers.');
    }
    GM_setValue(KEY_PUBLIC, key);
    return key;
  }

  function compareVersions(a,b) {
    const left = String(a || '').split('.').map(v => Number.parseInt(v,10) || 0);
    const right = String(b || '').split('.').map(v => Number.parseInt(v,10) || 0);
    for (let i=0;i<Math.max(left.length,right.length);i++) {
      const diff = (left[i] || 0) - (right[i] || 0);
      if (diff) return diff;
    }
    return 0;
  }

  async function checkWorkerScriptUpdate(showFeedback = true) {
    if (updateCheckInFlight) return latestWorkerVersion;
    updateCheckInFlight = true;
    updateStatus = 'Checking Worker…';
    lastSignature = '';
    render();
    try {
      const response = await fetch(WORKER_BASE_URL + '/poker/version', {
        method:'GET', cache:'no-store', headers:{'Accept':'application/json'}
      });
      if (!response.ok) throw new Error('Worker version check returned HTTP ' + response.status);
      const meta = await response.json();
      const version = String(meta?.version || '').trim();
      if (!/^\d+(?:\.\d+){1,3}$/.test(version)) throw new Error('Worker returned an invalid Poker version.');
      latestWorkerVersion = version;
      updateStatus = compareVersions(version,VERSION) > 0
        ? 'Update v' + version + ' available.'
        : 'Up to date (v' + VERSION + ').';
      return version;
    } catch (error) {
      updateStatus = 'Update check failed: ' + String(error?.message || error);
      if (!showFeedback) console.warn('[Beaver Poker] ' + updateStatus);
      return '';
    } finally {
      updateCheckInFlight = false;
      lastSignature = '';
      render();
    }
  }

  function openWorkerScriptInstaller() {
    const key = getPublicKey();
    if (!/^[A-Za-z0-9]{16,32}$/.test(key)) {
      updateStatus = 'Save a valid Torn Public Key first.';
      lastSignature = '';
      render();
      return;
    }
    const url = WORKER_BASE_URL + '/poker/script.user.js?key=' +
      encodeURIComponent(key) + '&t=' + Date.now();
    window.open(url,'_blank','noopener');
  }

  async function handleUpdateButtonClick() {
    if (latestWorkerVersion && compareVersions(latestWorkerVersion,VERSION) > 0) {
      openWorkerScriptInstaller();
      return;
    }
    const version = await checkWorkerScriptUpdate(true);
    if (version && compareVersions(version,VERSION) > 0) openWorkerScriptInstaller();
  }

  // --------------------------------------------------
  // CARDS
  // --------------------------------------------------

  function getCardLabels(element) {
    if (!element) return [];

    return [...element.querySelectorAll('[aria-label]')]
      .map(el => clean(el.getAttribute('aria-label')))
      .filter(label =>
        /^(Ace|King|Queen|Jack|10|[2-9]) of (hearts|diamonds|clubs|spades)$/i
          .test(label)
      );
  }

  function parseCard(value) {
    if (value && typeof value === 'object') {
      const rank = Number(value.rank);
      const suit = String(value.suit || '').toLowerCase();

      if (rank >= 2 && rank <= 14 &&
          ['hearts','diamonds','clubs','spades'].includes(suit)) {
        return {rank,suit};
      }

      value = value.name || value.original || '';
    }

    const match = String(value || '').match(
      /^(Ace|King|Queen|Jack|10|[2-9]) of (hearts|diamonds|clubs|spades)$/i
    );

    if (!match) return null;

    return {
      rank:RANKS[match[1].toLowerCase()],
      suit:match[2].toLowerCase()
    };
  }

  // --------------------------------------------------
  // TABLE READER
  // --------------------------------------------------

  function getSelf(root) {
    return root.querySelector(`#player-${SELF_ID}`) ||
      root.querySelector('.self___VXZyh');
  }

  function readPlayer(element,isSelf = false) {
    if (!element) return null;

    const wrapper = element.querySelector(
      '[class*="playerWrapper"]'
    ) || element;

    const details = element.querySelector('[class*="detailsBox"]');
    const rawText = wrapper.innerText || '';
    const lines = rawText.split('\n').map(clean).filter(Boolean);

    const name = isSelf
      ? SELF_NAME
      : clean(details?.innerText?.split('\n')[0]) ||
        lines.find(line => !line.startsWith('$')) ||
        'Unknown';

    const stackLine = lines.find(line =>
      /^\$[\d,.]+(?:\s*[KMB])?$/i.test(line)
    );

    const positionClass = [...element.classList]
      .find(cls => cls.includes('playerPositioner-'));

    const id = isSelf
      ? SELF_ID
      : element.querySelector('[id^="player-"]')?.id
          ?.replace('player-','') ||
        element.querySelector('a[href*="profiles.php"]')
          ?.getAttribute('href')
          ?.match(/XID=(\d+)/i)?.[1] ||
        null;

    const roleOrAction = lines[lines.length - 1] || '';

    return {
      id,
      name,
      stack:numberFromText(stackLine),
      position:positionClass || (isSelf ? 'self' : null),
      roleOrAction,
      active:[...element.classList].some(c => c.includes('active')),
      folded:[...element.classList].some(c => c.includes('folded')) ||
        /\bfold(?:ed)?\b/i.test(roleOrAction),
      cards:isSelf
        ? getCardLabels(element.querySelector('.hand___X2Hus'))
        : [],
      text:clean(rawText)
    };
  }

  function readCommunity(root) {
    const element = root.querySelector('.communityCards___x5rxA');

    if (!element) return {label:null,cards:[]};

    return {
      label:element.getAttribute('aria-label'),
      cards:getCardLabels(element)
    };
  }

  function readActions(root) {
    const elements = [
      ...root.querySelectorAll('button,[role="button"],.btn___YsLNM')
    ];

    const visible = elements.filter(el =>
      el.getClientRects().length &&
      !el.disabled &&
      el.getAttribute('aria-disabled') !== 'true'
    );

    const labels = visible
      .map(el => clean(el.innerText || el.textContent).toUpperCase())
      .filter(Boolean);

    const callButton = labels.find(x =>
      /^CALL\s+\$?[\d,.]+[KMB]?\b/.test(x)
    );

    const raiseButton = labels.find(x => /^RAISE(?:\s|$)/.test(x));
    const checkButton = labels.find(x => /^CHECK(?:\s|$)/.test(x));
    const foldButton = labels.find(x => /^FOLD(?:\s|$)/.test(x));

    const callMatch = callButton?.match(
      /^CALL\s+(\$?[\d,.]+[KMB]?)/
    );

    const input = root.querySelector(
      'input.input-money:not([type="hidden"])'
    );

    const callAmount = callMatch
      ? money(callMatch[1])
      : null;

    return {
      available:labels,
      callAmount,
      raiseTarget:input ? money(input.value) : null,
      hasCall:!!callButton,
      hasCheck:!!checkButton,
      hasRaise:!!raiseButton,
      hasFold:!!foldButton,
      callButton:callButton || null,
      raiseButton:raiseButton || null,
      checkButton:checkButton || null,
      foldButton:foldButton || null,
      controlsVisible:visible.length > 0
    };
  }

  function readHistory(root) {
    const panel = root.querySelector('.panel___EmKgy');
    const text = panel?.innerText || '';

    const matches = [
      ...text.matchAll(/Game\s+([a-f0-9]+)\s+started/gi)
    ];

    const currentGameId = matches.length
      ? matches[matches.length - 1][1]
      : null;

    let currentGameHistory = text;

    if (currentGameId) {
      const marker = `Game ${currentGameId} started`;
      const start = text.lastIndexOf(marker);
      if (start >= 0) currentGameHistory = text.slice(start);
    }

    const streets = [
      ...currentGameHistory.matchAll(
        /The (preflop|flop|turn|river)/gi
      )
    ];

    const street = streets.length
      ? streets[streets.length - 1][1].toLowerCase()
      : null;

    return {currentGameId,street,currentGameHistory};
  }

  function readPot(root) {
    const wrappers = [
      ...root.querySelectorAll('[class*="potsWrapper"]')
    ];

    for (const wrapper of wrappers) {
      const text = clean(wrapper.innerText);
      const match = text.match(
        /\bPOT\s*:\s*\$?\s*([\d,]+(?:\.\d+)?\s*[KMB]?)/i
      );

      if (match) {
        const amount = money(match[1]);

        if (amount !== null) {
          return {
            amount,
            verified:true,
            source:'Explicit POT label',
            text
          };
        }
      }
    }

    return {
      amount:null,
      verified:false,
      source:'No explicit POT label found',
      text:null
    };
  }

  function readPotCandidates(root) {
    return [...root.querySelectorAll('[class*="pot"]')]
      .slice(0,30)
      .map(el => ({
        className:String(el.className || '').slice(0,140),
        text:clean(el.innerText).slice(0,100)
      }))
      .filter(item => item.text);
  }

  // --------------------------------------------------
  // TURN DETECTION
  // --------------------------------------------------

  function readTurn(history,actions) {
    const text = history.currentGameHistory || '';

    const thinkingMatches = [
      ...text.matchAll(/([^\n]+?)\s+is thinking(?:\.{1,3})?/gi)
    ];

    const thinking = thinkingMatches.length
      ? clean(thinkingMatches[thinkingMatches.length - 1][1])
      : null;

    if (thinking) {
      const normalized = thinking.toLowerCase();

      const isSelf =
        normalized.includes(SELF_NAME.toLowerCase()) ||
        normalized === 'you';

      if (isSelf) {
        return {
          status:'YOUR TURN',
          waitingFor:null,
          source:'History thinking indicator'
        };
      }

      return {
        status:'WAIT',
        waitingFor:thinking,
        source:'History thinking indicator'
      };
    }

    if (actions.hasCall || actions.hasCheck ||
        actions.hasRaise || actions.hasFold) {
      return {
        status:'YOUR TURN',
        waitingFor:null,
        source:'Visible enabled betting controls'
      };
    }

    return {
      status:'UNKNOWN',
      waitingFor:null,
      source:'Turn could not be confirmed'
    };
  }

  function readState() {
    const root = document.querySelector(ROOT_SELECTOR);
    if (!root) return null;

    const selfElement = getSelf(root);
    const self = readPlayer(selfElement,true);

    const timerLabels = selfElement
      ? [...selfElement.querySelectorAll('[aria-label]')]
          .map(el => el.getAttribute('aria-label'))
          .filter(Boolean)
      : [];

    const secondsRemaining = Number(
      timerLabels.find(label =>
        /seconds remaining/i.test(label)
      )?.match(/\d+/)?.[0]
    ) || null;

    const timebank = Number(
      timerLabels.find(label =>
        /seconds in timebank/i.test(label)
      )?.match(/\d+/)?.[0]
    ) || 0;

    const opponents = [
      ...root.querySelectorAll('.players___Z3Uxc > div')
    ].map(element => readPlayer(element));

    const community = readCommunity(root);
    const history = readHistory(root);
    const actions = readActions(root);
    const pot = readPot(root);
    const turn = readTurn(history,actions);

    return {
      timestamp:new Date().toISOString(),
      gameId:history.currentGameId,
      street:history.street,
      self:{...self,secondsRemaining,timebank},
      opponents,
      community,
      pot:pot.amount,
      potVerified:pot.verified,
      potSource:pot.source,
      potText:pot.text,
      potCandidates:readPotCandidates(root),
      actions,
      turn,
      history:history.currentGameHistory
    };
  }

  // --------------------------------------------------
  // HAND EVALUATOR
  // --------------------------------------------------

  function combinations(items,size) {
    const out = [];

    function walk(start,chosen) {
      if (chosen.length === size) {
        out.push(chosen);
        return;
      }

      for (let i = start; i <= items.length-(size-chosen.length); i++) {
        walk(i+1,[...chosen,items[i]]);
      }
    }

    walk(0,[]);
    return out;
  }

  function straightHigh(ranks) {
    const unique = [...new Set(ranks)].sort((a,b) => b-a);
    if (unique.includes(14)) unique.push(1);

    for (let i = 0; i <= unique.length-5; i++) {
      const group = unique.slice(i,i+5);

      if (group[0]-group[4] === 4 &&
          new Set(group).size === 5) {
        return group[0] === 1 ? 5 : group[0];
      }
    }

    return 0;
  }

  function evaluateFive(cards) {
    const ranks = cards.map(c => c.rank).sort((a,b) => b-a);
    const suits = cards.map(c => c.suit);
    const flush = suits.every(s => s === suits[0]);
    const straight = straightHigh(ranks);

    const counts = {};
    ranks.forEach(r => counts[r] = (counts[r] || 0)+1);

    const groups = Object.entries(counts)
      .map(([rank,count]) => ({rank:Number(rank),count}))
      .sort((a,b) => b.count-a.count || b.rank-a.rank);

    if (flush && straight) return {score:[8,straight],category:8};

    if (groups[0].count === 4) {
      return {
        score:[7,groups[0].rank,groups[1].rank],
        category:7
      };
    }

    if (groups[0].count === 3 && groups[1].count === 2) {
      return {
        score:[6,groups[0].rank,groups[1].rank],
        category:6
      };
    }

    if (flush) return {score:[5,...ranks],category:5};
    if (straight) return {score:[4,straight],category:4};

    if (groups[0].count === 3) {
      return {
        score:[3,groups[0].rank,
          ...groups.slice(1).map(g => g.rank).sort((a,b) => b-a)],
        category:3
      };
    }

    if (groups[0].count === 2 && groups[1].count === 2) {
      const pairs = groups.filter(g => g.count === 2)
        .map(g => g.rank).sort((a,b) => b-a);

      const kicker = groups.find(g => g.count === 1)?.rank || 0;

      return {score:[2,...pairs,kicker],category:2};
    }

    if (groups[0].count === 2) {
      return {
        score:[1,groups[0].rank,
          ...groups.slice(1).map(g => g.rank).sort((a,b) => b-a)],
        category:1
      };
    }

    return {score:[0,...ranks],category:0};
  }

  function compare(a,b) {
    for (let i = 0; i < Math.max(a.length,b.length); i++) {
      const diff = (a[i] || 0)-(b[i] || 0);
      if (diff) return diff;
    }
    return 0;
  }

  function evaluateHand(hole,board) {
    const cards = [...hole,...board]
      .map(parseCard).filter(Boolean);

    if (cards.length < 5) return null;

    let best = null;

    for (const five of combinations(cards,5)) {
      const result = evaluateFive(five);

      if (!best || compare(result.score,best.score) > 0) {
        best = result;
        best.cards = five;
      }
    }

    return best;
  }

  function boardPairInfo(hand,hole,board) {
    if (!hand || hand.category !== 1) return null;

    const pairRank = hand.score[1];
    const parsedBoard = board.map(parseCard).filter(Boolean);
    const parsedHole = hole.map(parseCard).filter(Boolean);

    const boardCount = parsedBoard.filter(
      card => card.rank === pairRank
    ).length;

    const holeCount = parsedHole.filter(
      card => card.rank === pairRank
    ).length;

    if (boardCount >= 2 && holeCount === 0) {
      return {
        shared:true,
        rank:pairRank,
        kicker:hand.score[2] || 0
      };
    }

    return null;
  }

  function describeHand(hand,hole = [],board = []) {
    if (!hand) return 'Not enough cards to evaluate';

    const s = hand.score;
    const shared = boardPairInfo(hand,hole,board);

    if (shared) {
      return 'Shared pair of '+NAMES[shared.rank]+'s (board pair)';
    }

    switch (hand.category) {
      case 8: return NAMES[s[1]]+'-high straight flush';
      case 7: return 'Four of a kind — '+NAMES[s[1]]+'s';
      case 6: return 'Full house — '+NAMES[s[1]]+'s full of '+NAMES[s[2]]+'s';
      case 5: return 'Flush';
      case 4: return NAMES[s[1]]+'-high straight';
      case 3: return 'Three of a kind — '+NAMES[s[1]]+'s';
      case 2: return 'Two pair — '+NAMES[s[1]]+'s and '+NAMES[s[2]]+'s';
      case 1: return 'Pair of '+NAMES[s[1]]+'s';
      default: return NAMES[s[1]]+'-high';
    }
  }

  function analyzeDraw(hole,board) {
    const parsedHole = hole.map(parseCard).filter(Boolean);
    const parsedBoard = board.map(parseCard).filter(Boolean);
    const cards = [...parsedHole,...parsedBoard];

    if (parsedBoard.length < 3 || parsedBoard.length >= 5 || cards.length < 5) {
      return {
        text:'No active draw detected',
        outs:0,flushOuts:0,straightOuts:0
      };
    }

    const known = new Set(cards.map(c => c.rank+'-'+c.suit));
    const suitCounts = {};
    const holeSuitCounts = {};
    cards.forEach(c => {
      suitCounts[c.suit] = (suitCounts[c.suit] || 0)+1;
    });
    parsedHole.forEach(c => {
      holeSuitCounts[c.suit] = (holeSuitCounts[c.suit] || 0)+1;
    });

    // A four-flush entirely on the board is not our personal flush draw.
    // We need at least one matching hole card, and exactly four known cards
    // of that suit; five already means the flush is made.
    const flushSuit = Object.keys(suitCounts).find(s =>
      suitCounts[s] === 4 && (holeSuitCounts[s] || 0) >= 1
    );

    const flushCards = new Set();
    if (flushSuit) {
      for (let rank = 2; rank <= 14; rank++) {
        const key = rank+'-'+flushSuit;
        if (!known.has(key)) flushCards.add(key);
      }
    }

    const ranks = [...new Set(cards.map(c => c.rank))];
    if (ranks.includes(14)) ranks.push(1);

    const straightRanks = new Set();
    for (let start = 1; start <= 10; start++) {
      const window = [start,start+1,start+2,start+3,start+4];
      if (window.filter(r => ranks.includes(r)).length === 4) {
        const missing = window.find(r => !ranks.includes(r));
        if (missing) straightRanks.add(missing === 1 ? 14 : missing);
      }
    }

    const straightCards = new Set();
    for (const rank of straightRanks) {
      for (const suit of ['hearts','diamonds','clubs','spades']) {
        const key = rank+'-'+suit;
        if (!known.has(key)) straightCards.add(key);
      }
    }

    // Count unique cards, not the sum of overlapping flush and straight outs.
    const combinedOuts = new Set([...flushCards,...straightCards]);
    const outs = combinedOuts.size;
    const flushOuts = flushCards.size;
    const straightOuts = straightCards.size;
    const descriptions = [];

    if (flushOuts) descriptions.push('Flush draw ('+flushOuts+' outs)');
    if (straightOuts) descriptions.push('Straight draw ('+straightOuts+' outs)');

    return {
      text:descriptions.join(' · ') || 'No active flush or straight draw detected',
      outs,
      flushOuts,
      straightOuts,
      uniqueOuts:outs,
      overlappingOuts:flushOuts+straightOuts-outs
    };
  }

  function streetOf(board) {
    if (board.length >= 5) return 'River';
    if (board.length === 4) return 'Turn';
    if (board.length === 3) return 'Flop';
    if (board.length === 0) return 'Preflop';
    return 'Waiting for flop';
  }

  // --------------------------------------------------
  // OPPONENT COUNT + MONTE CARLO EQUITY
  // --------------------------------------------------

  function isFoldedPlayer(player) {
    const status = String(player?.roleOrAction || '').toLowerCase();

    return player?.folded ||
      status === 'fold' ||
      status === 'folded' ||
      status.includes('sitting out');
  }

  function getActiveOpponents(state) {
    return (state.opponents || []).filter(player =>
      player && !isFoldedPlayer(player)
    );
  }

  function makeDeck(excluded) {
    const suits = ['hearts','diamonds','clubs','spades'];
    const deck = [];

    for (let rank = 2; rank <= 14; rank++) {
      for (const suit of suits) {
        if (!excluded.has(rank+'-'+suit)) {
          deck.push({rank,suit});
        }
      }
    }

    return deck;
  }

  function shuffle(deck) {
    for (let i = deck.length-1; i > 0; i--) {
      const j = Math.floor(Math.random()*(i+1));
      [deck[i],deck[j]] = [deck[j],deck[i]];
    }
    return deck;
  }

  function estimateEquity(state) {
    const hole = (state.self?.cards || [])
      .map(parseCard).filter(Boolean);

    const board = (state.community?.cards || [])
      .map(parseCard).filter(Boolean);

    const opponents = getActiveOpponents(state).length;

    if (hole.length !== 2 || board.length > 5 ||
        opponents < 1 || opponents > 9) {
      return null;
    }

    const excluded = new Set();

    for (const card of [...hole,...board]) {
      const key = card.rank+'-'+card.suit;
      if (excluded.has(key)) return null;
      excluded.add(key);
    }

    const missingBoard = 5-board.length;
    const cardsNeeded = opponents*2+missingBoard;

    if (cardsNeeded > 52-excluded.size) return null;

    let shares = 0;
    let wins = 0;
    let ties = 0;
    let completed = 0;

    for (let sim = 0; sim < EQUITY_SIMULATIONS; sim++) {
      const deck = shuffle(makeDeck(excluded));
      let index = 0;

      const opponentHands = [];

      for (let i = 0; i < opponents; i++) {
        opponentHands.push([
          deck[index++],
          deck[index++]
        ]);
      }

      const runout = [
        ...board,
        ...deck.slice(index,index+missingBoard)
      ];

      const heroHand = evaluateHand(hole,runout);
      if (!heroHand) continue;

      let bestScore = heroHand.score;
      let winners = 1;
      let heroWins = true;

      for (const opponentHole of opponentHands) {
        const opponentHand = evaluateHand(opponentHole,runout);
        if (!opponentHand) continue;

        const result = compare(opponentHand.score,bestScore);

        if (result > 0) {
          bestScore = opponentHand.score;
          winners = 1;
          heroWins = false;
        } else if (result === 0) {
          winners++;
        }
      }

      if (heroWins && winners === 1) {
        wins++;
        shares += 1;
      } else if (heroWins && winners > 1) {
        ties++;
        shares += 1/winners;
      }

      completed++;
    }

    if (!completed) return null;

    return {
      equity:shares/completed,
      outrightWinRate:wins/completed,
      tieRate:ties/completed,
      opponents,
      simulations:completed,
      model:'Random opponent cards'
    };
  }

  // --------------------------------------------------
  // ADVISOR ACTIONS
  // --------------------------------------------------

  function readAdvisorActions(state,root) {
    const elements = root
      ? [...root.querySelectorAll('button,[role="button"],.btn___YsLNM')]
      : [];

    const labels = elements
      .filter(el =>
        el.getClientRects().length &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true'
      )
      .map(el => clean(el.innerText || el.textContent).toUpperCase())
      .filter(Boolean);

    const callButton = labels.find(x =>
      /^CALL\s+\$?[\d,.]+[KMB]?\b/.test(x)
    );

    const checkButton = labels.find(x => /^CHECK(?:\s|$)/.test(x));
    const raiseButton = labels.find(x => /^RAISE(?:\s|$)/.test(x));
    const foldButton = labels.find(x => /^FOLD(?:\s|$)/.test(x));

    const match = callButton?.match(
      /^CALL\s+(\$?[\d,.]+[KMB]?)/
    );

    const domCall = match ? money(match[1]) : null;
    const readerCall = money(state.actions?.callAmount);

    const callAmount = domCall !== null
      ? domCall
      : readerCall !== null ? readerCall : 0;

    const readerActions = (state.actions?.available || [])
      .map(x => String(x).toUpperCase());

    const hasCall = !!callButton ||
      readerActions.some(x => /^CALL\s+\$/.test(x));

    const hasCheck = !!checkButton ||
      readerActions.some(x => /^CHECK(?:\s|$)/.test(x));

    const hasRaise = !!raiseButton ||
      readerActions.some(x => /^RAISE(?:\s|$)/.test(x));

    const hasFold = !!foldButton ||
      readerActions.some(x => /^FOLD(?:\s|$)/.test(x));

    return {
      callAmount:Math.max(0,callAmount),
      hasCall,hasCheck,hasRaise,hasFold,
      available:[
        callButton || (hasCall ? 'Call' : null),
        checkButton || (hasCheck ? 'Check' : null),
        raiseButton || (hasRaise ? 'Raise' : null),
        foldButton || (hasFold ? 'Fold' : null)
      ].filter(Boolean)
    };
  }

  function getStack(state) {
    const parsed = money(state.self?.stack);
    return parsed === null ? null : parsed;
  }

  // Suggested chips to commit for the recommended action. Advisory only.
  function suggestedActionAmount(state,hand,draw,street,actions,advice) {
    const action = advice[0];
    const stack = getStack(state);
    const call = Math.max(0,Number(actions.callAmount) || 0);

    if (action === 'WAIT') return {amount:null,label:'Waiting for a reliable action read'};
    if (action === 'FOLD' || action === 'CHECK') {
      return {amount:0,label:action === 'CHECK' ? 'No chips required' : 'No additional chips'};
    }
    if (action === 'CALL') {
      return actions.hasCall && call > 0
        ? {amount:Math.min(call,stack ?? call),label:'Call amount'}
        : {amount:null,label:'Call amount unavailable'};
    }
    if (action !== 'RAISE') return {amount:null,label:'No sizing recommendation'};
    if (stack === null || stack <= 0) return {amount:null,label:'Stack not verified'};
    if (!state.potVerified || !Number.isFinite(state.pot) || state.pot <= 0) {
      return {amount:null,label:'Pot not verified; refusing to guess a size'};
    }

    // Preflop sizing is withheld when the blind/current wager is unknown.
    if (street === 'Preflop') {
      if (call <= 0) return {amount:null,label:'Preflop blind size not detected'};
      const raiseIncrement = Math.max(call * 2, state.pot * 0.50);
      return {
        amount:Math.min(stack,Math.round(call + raiseIncrement)),
        label:'Estimated total chips to commit (preflop)'
      };
    }

    const category = hand?.category ?? -1;
    let fraction = 0.50;
    if (category >= 7) fraction = 0.75;
    else if (category >= 5) fraction = 0.70;
    else if (category >= 3) fraction = 0.65;
    else if (category === 2) fraction = 0.60;
    else if (category === 1) fraction = 0.50;
    else if (draw?.outs >= 12) fraction = 0.55;
    else if (draw?.outs >= 8) fraction = 0.45;

    const amount = call > 0
      ? call + Math.max(call, state.pot * fraction)
      : state.pot * fraction;
    return {
      amount:Math.min(stack,Math.ceil(amount / 10) * 10),
      label:call > 0
        ? 'Estimated total chips to commit (call + raise)'
        : 'Suggested opening bet'
    };
  }

  function formatMoneyAmount(value) {
    return value === null || value === undefined
      ? 'Unavailable'
      : '  function decide(action,reason,confidence,actions) {
    if (action === 'RAISE' && !actions.hasRaise) {
      if (actions.hasCheck) action = 'CHECK';
      else if (actions.hasCall) action = 'CALL';
      else if (actions.hasFold) action = 'FOLD';
    }

    if (action === 'CALL' && !actions.hasCall) {
      if (actions.hasCheck) action = 'CHECK';
      else if (actions.hasFold) action = 'FOLD';
    }

    if (action === 'CHECK' && !actions.hasCheck) {
      if (actions.hasCall) action = 'CALL';
      else if (actions.hasFold) action = 'FOLD';
    }

    if (action === 'FOLD' && !actions.hasFold) {
      if (actions.hasCheck) action = 'CHECK';
      else if (actions.hasCall) action = 'CALL';
    }

    return [action,reason,confidence];
  }

  // --------------------------------------------------
  // POT ODDS + EQUITY DECISIONS
  // --------------------------------------------------

  function calculatePotOdds(state,actions) {
    if (!state.potVerified ||
        state.pot === null ||
        actions.callAmount === null ||
        actions.callAmount <= 0) {
      return null;
    }

    const total = state.pot + actions.callAmount;
    if (total <= 0) return null;

    return actions.callAmount/total;
  }

  function equityDecision(equity,potOdds,actions,state) {
    if (!equity || potOdds === null || !actions.hasCall) {
      return null;
    }

    const stack = getStack(state);
    const stackRatio = stack && actions.callAmount > 0
      ? actions.callAmount/stack
      : null;

    // Small safety margin for simulation noise and unknown betting ranges.
    let requiredEquity = potOdds+0.03;

    // A call committing a large portion of the stack needs more caution.
    if (stackRatio !== null && stackRatio > 0.30) {
      requiredEquity += 0.04;
    }

    const actualEquity = equity.equity;
    const edge = actualEquity-potOdds;

    if (actualEquity >= requiredEquity) {
      return decide(
        'CALL',
        'Estimated equity is '+(actualEquity*100).toFixed(1)+
        '%, above the '+(potOdds*100).toFixed(1)+
        '% break-even pot-odds threshold. Includes a safety margin for uncertainty.',
        equity.opponents >= 4 ? 'Low' : 'Medium',
        actions
      );
    }

    if (actualEquity >= potOdds && actualEquity < requiredEquity) {
      return decide(
        'FOLD',
        'Mathematically close: estimated equity is above break-even but does not clear the safety margin. Strategically marginal because opponent ranges are unknown.',
        'MARGINAL',
        actions
      );
    }

    return decide(
      'FOLD',
      'Estimated equity is '+(actualEquity*100).toFixed(1)+
      '%, below the '+(potOdds*100).toFixed(1)+
      '% break-even threshold. This is a mathematical price-based fold, not proof that the hand is beaten.',
      equity.opponents >= 4 ? 'Low' : 'Medium',
      actions
    );
  }

  function drawCallThreshold(outs,street,opponents) {
    if (!outs || outs <= 0) return 0;
    // On the flop there are two cards to come; on the turn only one.
    const unseen = street === 'Flop' ? 47 : 46;
    const rawHitChance = street === 'Flop'
      ? 1 - ((unseen-outs)/unseen)*((unseen-1-outs)/(unseen-1))
      : outs/unseen;
    // Discount for dirty/overlapping outs and the extra competition in multiway pots.
    const opponentFactor = opponents <= 1 ? 0.90 : opponents <= 3 ? 0.80 : 0.70;
    return rawHitChance * opponentFactor;
  }

  function advise(state,hand,draw,street,actions,potOdds,sharedPair,equity) {
    const call = actions.callAmount;
    const canCheck = call === 0 && actions.hasCheck;
    const facingBet = call > 0;
    const stack = getStack(state);
    const stackRatio = stack && facingBet ? call/stack : null;
    const cat = hand?.category ?? -1;
    const opponents = getActiveOpponents(state).length;
    const drawThreshold = drawCallThreshold(draw.outs,street,opponents);

    // Do not turn an incomplete control read into an automatic fold.
    // A zero call with no detected check/raise control is an unknown action
    // state, not proof that folding is the correct poker decision.
    if (call === 0 && !actions.hasCheck && !actions.hasRaise &&
        actions.hasFold) {
      return decide('WAIT',
        'No call is due, but the available controls do not confirm a check. Waiting for the action controls to finish loading rather than folding on an incomplete read.',
        'Low',actions);
    }

    // PRE-FLOP: use hand quality and price, not a blanket stack-commitment rule.
    if (street === 'Preflop') {
      const cards = (state.self?.cards || []).map(parseCard).filter(Boolean);
      if (cards.length !== 2) {
        return decide('WAIT','Hole cards have not finished loading, so the starting hand cannot be evaluated safely. Waiting instead of issuing a blind fold.','Low',actions);
      }
      const [a,b] = [...cards].sort((x,y) => y.rank-x.rank);
      const suited = a.suit === b.suit;
      const pair = a.rank === b.rank;
      const premiumPair = pair && a.rank >= 10;
      const playablePair = pair && a.rank >= 2;
      const premiumAce = a.rank === 14 && b.rank >= 11;
      const strongAce = a.rank === 14 && b.rank >= 10;
      const broadway = a.rank >= 11 && b.rank >= 10;
      const suitedAce = suited && a.rank === 14;
      const suitedConnector = suited && a.rank >= 6 && a.rank-b.rank <= 2;
      const playableSuited = suited && a.rank >= 10 && b.rank >= 8;
      const speculativeKing = suited && a.rank === 13 && b.rank >= 5;
      const speculativeGapper = suited && a.rank >= 7 && a.rank-b.rank === 3 && b.rank >= 5;
      const premium = premiumPair || premiumAce;
      const playable = playablePair || strongAce || broadway ||
        suitedAce || suitedConnector || playableSuited;
      const speculative = speculativeKing || speculativeGapper;
      const cheapPrice = potOdds !== null
        ? potOdds <= (opponents >= 4 ? 0.10 : opponents >= 2 ? 0.14 : 0.18)
        : stackRatio !== null && stackRatio <= 0.04;

      if (canCheck) {
        if (premium || ((playable || speculative) && actions.hasRaise &&
            (premiumAce || premiumPair || strongAce || broadway))) {
          return decide('RAISE','Strong starting hand with no call to face: take the initiative and build value.','Medium',actions);
        }
        return decide('CHECK','See the flop for free; preserve the pot with a hand that does not need to build it yet.','Medium',actions);
      }
      if (premium) {
        return decide('RAISE','Premium starting hand. Raise for value rather than just calling.','High',actions);
      }
      if (playable) {
        if (stackRatio !== null && stackRatio > 0.45 && !playablePair && !premiumAce) {
          return decide('FOLD','This speculative hand is too expensive relative to the remaining stack.','Medium',actions);
        }
        return decide('CALL','Playable starting hand. Continue at a sensible price; stack commitment alone is not a reason to fold.','Medium',actions);
      }
      if (speculative && cheapPrice) {
        return decide('CALL','Suited king or suited one-gapper with a cheap price: continue for its flush and straight potential, but do not pay a large raise to chase it.','Low',actions);
      }
      if (stackRatio !== null && stackRatio <= 0.04) {
        return decide('CALL','The call is very small relative to the remaining stack, so the price can justify seeing a flop.','Low',actions);
      }
      return decide('FOLD','This starting hand is outside the profitable continue range at the current price.','Medium',actions);
    }

    if (!hand) {
      if (canCheck) return decide('CHECK','No complete made hand yet; take the free card.','Low',actions);
      if (draw.outs >= 8 && potOdds !== null &&
          potOdds <= drawThreshold) {
        return decide('CALL','The draw has enough improvement potential for the verified price.','Low',actions);
      }
      return decide('FOLD','No made hand and no sufficiently priced draw.','Low',actions);
    }

    // MONSTERS: keep betting and raising for value.
    if (cat >= 7) {
      return decide(actions.hasRaise ? 'RAISE' : 'CALL',
        describeHand(hand,state.self.cards,state.community.cards)+'. Very strong hand: build the pot and charge weaker hands.','High',actions);
    }
    if (cat >= 5) {
      return decide(actions.hasRaise ? 'RAISE' : 'CALL',
        'Flush or full-house strength: play for value instead of passively checking.','High',actions);
    }
    if (cat === 4 || cat === 3) {
      if (!facingBet && actions.hasRaise) {
        return decide('RAISE','Straight or three of a kind: make a value bet while weaker hands can still pay.','High',actions);
      }
      if (facingBet && actions.hasRaise && (potOdds === null || potOdds <= 0.28)) {
        return decide('RAISE','Strong made hand: raise for value unless the price is already extreme.','Medium',actions);
      }
      if (facingBet && potOdds !== null && potOdds > 0.45) {
        return decide('FOLD','Even a strong hand needs caution when the verified call price is exceptionally high.','Medium',actions);
      }
      return decide(facingBet ? 'CALL' : 'CHECK',
        'Strong made hand. Continue; do not fold solely because the call is a large fraction of your stack.','Medium',actions);
    }
    if (cat === 2) {
      if (!facingBet && actions.hasRaise) {
        return decide('RAISE','Two pair is usually strong enough to bet for value.','High',actions);
      }
      if (facingBet && actions.hasRaise && potOdds !== null && potOdds <= 0.18) {
        return decide('RAISE','Two pair facing a manageable bet: raise for value while weaker pairs and draws can continue.','Medium',actions);
      }
      if (facingBet && potOdds !== null && potOdds > 0.40) {
        return decide('FOLD','Two pair facing an unusually expensive verified price; stronger hands are plausible. This is a strategic caution, not a certainty that you are beaten.','Medium',actions);
      }
      return decide(facingBet ? 'CALL' : 'CHECK',
        'Two pair is a strong made hand. Continue at normal prices instead of auto-folding based on stack size.','Medium',actions);
    }
    if (cat === 1 && sharedPair) {
      if (!facingBet) {
        return decide('CHECK','The pair is on the board; your private cards only improve the kickers.','Medium',actions);
      }
      if (equity && potOdds !== null && equity.equity >= potOdds + 0.04) {
        return decide('CALL','Your simulated share of the pot clears the verified price with a small margin.','Low',actions);
      }
      if (potOdds !== null && potOdds <= 0.10) {
        return decide('CALL','Shared board pair, but the call is small enough to continue for kicker value.','Low',actions);
      }
      return decide('FOLD','Shared board pair and no reliable kicker edge is established at this price.','Low',actions);
    }
    if (cat === 1) {
      const pairRank = hand.score[1];
      const boardRanks = (state.community?.cards || [])
        .map(parseCard).filter(Boolean).map(c => c.rank);
      const highestBoard = boardRanks.length ? Math.max(...boardRanks) : 0;
      const isTopPair = pairRank === highestBoard;
      const isOverpair = pairRank > highestBoard;
      const kicker = hand.score[2] || 0;
      const strongKicker = kicker >= 11;

      if (isOverpair || (isTopPair && strongKicker)) {
        if (!facingBet && actions.hasRaise) {
          return decide('RAISE',isOverpair
            ? 'Overpair: bet for value and deny free cards.'
            : 'Top pair with a strong kicker: value bet instead of checking back.','High',actions);
        }
        if (facingBet && actions.hasRaise && potOdds !== null && potOdds <= 0.12) {
          return decide('RAISE','Overpair or top pair with a strong kicker facing a small bet: raise for value and deny draws a cheap card.','Medium',actions);
        }
        if (facingBet && potOdds !== null && potOdds > 0.38) {
          return decide('FOLD','One pair facing a very expensive verified price; this is a strategic fold based on price and hand strength, not a certainty that you are beaten.','Medium',actions);
        }
        return decide(facingBet ? 'CALL' : 'CHECK',
          'Overpair or top pair with a strong kicker. Continue at ordinary prices; stack percentage alone is not a fold signal.','Medium',actions);
      }
      if (isTopPair) {
        if (!facingBet && actions.hasRaise) {
          return decide('RAISE','Top pair: make a measured value bet while weaker pairs and draws can call.','Medium',actions);
        }
        if (facingBet && potOdds !== null && potOdds <= 0.24) {
          return decide('CALL','Top pair can profitably continue against a reasonable verified price, even with a weaker kicker.','Medium',actions);
        }
        if (facingBet && potOdds !== null && potOdds <= 0.29) {
          return decide('FOLD','Close decision: the price is just outside the normal continue range for top pair with a weaker kicker. This is MARGINAL, not a high-certainty fold.','MARGINAL',actions);
        }
        if (facingBet && potOdds === null && stackRatio !== null && stackRatio <= 0.25) {
          return decide('CALL','Top pair is worth continuing with when the pot price cannot be verified and the call is moderate.','Low',actions);
        }
        return decide(facingBet ? 'FOLD' : 'CHECK',
          'Top pair with a weaker kicker: continue selectively, but avoid paying an excessive price.','Medium',actions);
      }
      if (!facingBet) {
        return decide('CHECK','Keep the pot controlled with a lower pair; take the free showdown card.','Medium',actions);
      }
      if (potOdds !== null && potOdds <= 0.14) {
        return decide('CALL','A lower pair has enough showdown value to continue at this small verified price.','Low',actions);
      }
      if (potOdds !== null && potOdds <= 0.18) {
        return decide('FOLD','Close decision with a lower pair: the price is slightly above the normal continue range. Marked marginal because board texture and opponent range are uncertain.','MARGINAL',actions);
      }
      if (draw.outs >= 8 && potOdds !== null && potOdds <= drawThreshold) {
        return decide('CALL','Pair plus draw: continue when the verified price gives the combined hand enough value.','Low',actions);
      }
      return decide('FOLD','Lower pair without a strong draw facing more than a small price. This is a strategic fold at the current price, not a claim that the opponent certainly has you beaten.','Medium',actions);
    }

    // DRAW-ONLY HANDS: call according to the immediate price; semi-bluff selectively.
    if (draw.outs >= 12) {
      if (!facingBet && actions.hasRaise && opponents <= 2) {
        return decide('RAISE','Strong combo draw in a short-handed pot: a semi-bluff can win immediately or improve.','Medium',actions);
      }
      if (!facingBet) {
        return decide('CHECK','Strong draw; take the free card in a multiway pot rather than bluffing into several players.','Medium',actions);
      }
      if (potOdds !== null && potOdds <= drawThreshold) {
        return decide('CALL','Strong draw has enough improvement potential for this street and verified price.','Medium',actions);
      }
      if (potOdds !== null && potOdds <= drawThreshold+0.04) {
        return decide('FOLD','Strong draw, but the price is just above the estimated draw threshold. This is a marginal price decision; outs may be dirty or opponent ranges stronger than random.','MARGINAL',actions);
      }
      return decide('FOLD','Strong draw, but the current call price is too high. This is a mathematical price-based fold, not proof the draw cannot win.','Medium',actions);
    }
    if (draw.outs >= 8) {
      if (!facingBet && actions.hasRaise && opponents <= 1) {
        return decide('RAISE','Good draw heads-up: mix in a semi-bluff rather than always playing passively.','Low',actions);
      }
      if (!facingBet) {
        return decide('CHECK','Take the free card with a good draw.','Medium',actions);
      }
      if (potOdds !== null && potOdds <= drawThreshold) {
        return decide('CALL','The verified price is reasonable for this draw on this street.','Low',actions);
      }
      if (potOdds !== null && potOdds <= drawThreshold+0.04) {
        return decide('FOLD','The draw is just short of the estimated price threshold. This is MARGINAL because outs and opponent ranges are uncertain.','MARGINAL',actions);
      }
      return decide('FOLD','The draw does not have enough immediate equity for this call price. This is a price-based estimate, not certainty.','Low',actions);
    }
    if (!facingBet) {
      return decide('CHECK','No made hand or strong draw: avoid a low-equity bluff and take the free card.','Low',actions);
    }
    // Random-card Monte Carlo is a guide, not a command: only use it as a
    // narrow tiebreaker for weak hands heads-up, never to overrule made hands.
    if (equity && opponents === 1 && potOdds !== null &&
        equity.equity >= potOdds + 0.08) {
      return decide('CALL','Heads-up simulation shows a meaningful equity cushion over the verified price.','Low',actions);
    }
    if (equity && opponents === 1 && potOdds !== null &&
        equity.equity >= potOdds-0.03) {
      return decide('FOLD','The random-card estimate is close to break-even but does not show a reliable edge. This is MARGINAL: opponent ranges and simulation uncertainty can change the result.','MARGINAL',actions);
    }
    return decide('FOLD','No made hand, no meaningful draw, and no clear price advantage. This is a strategic fold based on available information, not certainty.','Medium',actions);
  }

  // --------------------------------------------------
  // PANEL
  // --------------------------------------------------

  function createPanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;

    panel = document.createElement('section');
    panel.id = PANEL_ID;

    panel.style.cssText = `
      position:fixed;
      right:18px;
      top:180px;
      width:340px;
      max-height:72vh;
      overflow:auto;
      z-index:999999;
      background:#15191f;
      color:#f2f4f7;
      border:1px solid #46515e;
      border-radius:10px;
      padding:12px;
      font:13px/1.45 Arial,sans-serif;
      box-shadow:0 4px 18px #0008;
    `;

    // Drag the panel by its title bar without interfering with its controls.
    let dragState = null;

    panel.addEventListener('pointerdown',event => {
      const handle = event.target.closest('[data-razer-drag-handle]');
      if (!handle || event.button !== 0) return;

      const rect = panel.getBoundingClientRect();
      dragState = {
        pointerId:event.pointerId,
        offsetX:event.clientX-rect.left,
        offsetY:event.clientY-rect.top
      };

      panel.style.left = rect.left+'px';
      panel.style.top = rect.top+'px';
      panel.style.right = 'auto';
      panel.style.cursor = 'grabbing';
      handle.style.cursor = 'grabbing';
      try { panel.setPointerCapture(event.pointerId); } catch (_) {}
      event.preventDefault();
    });

    panel.addEventListener('pointermove',event => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;

      const maxLeft = Math.max(0,window.innerWidth-panel.offsetWidth);
      const maxTop = Math.max(0,window.innerHeight-48);
      const left = Math.min(maxLeft,Math.max(0,event.clientX-dragState.offsetX));
      const top = Math.min(maxTop,Math.max(0,event.clientY-dragState.offsetY));

      panel.style.left = left+'px';
      panel.style.top = top+'px';
    });

    const stopDragging = event => {
      if (!dragState || (event && event.pointerId !== dragState.pointerId)) return;
      const handle = panel.querySelector('[data-razer-drag-handle]');
      if (handle) handle.style.cursor = 'grab';
      panel.style.cursor = '';
      dragState = null;
    };

    panel.addEventListener('pointerup',stopDragging);
    panel.addEventListener('pointercancel',stopDragging);
    panel.addEventListener('lostpointercapture',stopDragging);

    document.body.appendChild(panel);
    return panel;
  }

  const panel = createPanel();

  function signatureFor(state,actions) {
    return JSON.stringify({
      gameId:state.gameId,
      cards:state.self?.cards,
      stack:state.self?.stack,
      board:state.community?.cards,
      opponents:(state.opponents || []).map(p => [
        p.id,p.roleOrAction,p.stack,p.folded
      ]),
      call:actions.callAmount,
      available:actions.available,
      street:state.street,
      pot:state.pot,
      turn:state.turn,
      history:state.history?.slice(-100),
      timer:state.self?.secondsRemaining
    });
  }

  function render() {
    const root = document.querySelector(ROOT_SELECTOR);

    if (root !== lastRoot) {
      lastRoot = root;

      if (observer) observer.disconnect();

      if (root) {
        observer = new MutationObserver(scheduleRender);
        observer.observe(root,{
          childList:true,
          subtree:true,
          characterData:true,
          attributes:true,
          attributeFilter:['class','aria-label','value']
        });
      }
    }

    if (!root) {
      if (panel.dataset.waiting !== '1') {
        panel.dataset.waiting = '1';
        panel.innerHTML = `
          <b>♠ Beaver Poker <span style="color:#8da6bd">v${VERSION}</span></b>
          <p style="color:#9eacba">Waiting for a poker table…</p>
        `;
      }
      latestState = null;
      return;
    }

    const state = readState();
    if (!state) return;

    latestState = state;
    window.RazersPokerState = state;

    const actions = readAdvisorActions(state,root);
    const signature = signatureFor(state,actions);

    if (signature === lastSignature && !panel.dataset.waiting) return;

    lastSignature = signature;
    delete panel.dataset.waiting;

    const hole = state.self?.cards || [];
    const board = state.community?.cards || [];
    const parsedBoard = board.map(parseCard).filter(Boolean);
    const street = streetOf(parsedBoard);

    const hand = evaluateHand(hole,board);
    const draw = analyzeDraw(hole,board);
    const sharedPair = boardPairInfo(hand,hole,board);
    const potOdds = calculatePotOdds(state,actions);
    const equity = estimateEquity(state);

    let advice;

    if (state.turn.status !== 'YOUR TURN') {
      const reason = state.turn.status === 'WAIT'
        ? 'Waiting for '+state.turn.waitingFor+'. No action is recommended while another player is thinking.'
        : 'It is not possible to confirm that it is your turn. Waiting for reliable turn information.';

      advice = ['WAIT',reason,'—'];
    } else {
      advice = advise(
        state,hand,draw,street,actions,potOdds,sharedPair,equity
      );
    }

    const players = state.opponents || [];

    const folded = players.filter(isFoldedPlayer).length;
    const active = getActiveOpponents(state).length;

    const actionColor = {
      CALL:'#8fc7f2',
      FOLD:'#f08b82',
      RAISE:'#9ed2a8',
      CHECK:'#e7bd79',
      WAIT:'#e7bd79'
    }[advice[0]] || '#ffffff';

    const playerRows = [
      state.self,
      ...players
    ].map(player => `
      <div style="padding:3px 0;border-bottom:1px solid #303943">
        <b>${escapeHTML(player.name)}</b>
        <span style="float:right">${
          player.stack === null || player.stack === undefined
            ? '?'
            : '$'+player.stack.toLocaleString()
        }</span>
        <div style="font-size:11px;color:#aab4c0">
          ${escapeHTML(player.roleOrAction || 'Status unknown')}
          ${player.position ? ' · '+escapeHTML(player.position) : ''}
        </div>
      </div>
    `).join('');

    const candidateRows = (state.potCandidates || [])
      .map(item => `
        <div style="margin:4px 0">
          <span style="color:#e7bd79">${escapeHTML(item.className)}</span>
          <br>${escapeHTML(item.text)}
        </div>
      `).join('');

    const potDisplay = state.potVerified
      ? '$'+state.pot.toLocaleString()
      : 'Unverified';

    const oddsDisplay = potOdds === null
      ? 'Unavailable'
      : (potOdds*100).toFixed(1)+'%';

    const equityDisplay = equity
      ? (equity.equity*100).toFixed(1)+'%'
      : 'Unavailable';
    const actionAmount = suggestedActionAmount(
      state,hand,draw,street,actions,advice
    );

    const parsedHole = hole.map(parseCard).filter(Boolean);
    const bestHandDisplay = !hand && street === 'Preflop' &&
      parsedHole.length === 2 && parsedHole[0].rank === parsedHole[1].rank
        ? 'Pocket Pair — '+NAMES[parsedHole[0].rank]+'s'
        : describeHand(hand,hole,board);

    const turnDisplay = state.turn.status === 'WAIT'
      ? 'Waiting: '+state.turn.waitingFor
      : state.turn.status;

    panel.innerHTML = `
      <div data-razer-drag-handle
           title="Drag to move the poker assistant"
           style="display:flex;justify-content:space-between;align-items:center;
                  cursor:grab;user-select:none;touch-action:none;
                  margin:-3px -3px 4px;padding:3px">
        <b style="font-size:15px">♠ Beaver Poker <span style="font-size:10px;color:#8da6bd">↕ MOVE</span></b>
        <span style="font-size:11px;color:#8da6bd">v${VERSION}</span>
      </div>

      <div style="color:#9eacba;margin:5px 0 10px">
        ${escapeHTML(street)} · ${active} active opponents · ${folded} folded
      </div>

      <div style="background:#263746;border-radius:7px;padding:10px;margin-bottom:10px">
        <div style="font-size:11px;color:#a9c6df">RECOMMENDATION</div>
        <div style="font-size:23px;font-weight:bold;margin:3px 0;color:${actionColor}">
          ${escapeHTML(advice[0])}
        </div>
        ${escapeHTML(advice[1])}
        <div style="font-size:11px;color:#e7bd79;margin-top:5px">
          Confidence: ${escapeHTML(advice[2])}
        </div>
      </div>

      <div style="margin-bottom:8px">
        <b>YOUR BEST HAND</b><br>
        <span style="font-size:16px;color:#9ed2a8">
          ${escapeHTML(bestHandDisplay)}
        </span>
      </div>

      <div style="margin-bottom:6px">
        <b>Your cards:</b> ${escapeHTML(hole.join(' · ') || 'Not detected')}
      </div>

      <div style="margin-bottom:6px">
        <b>Board:</b> ${escapeHTML(board.join(' · ') || 'Not dealt')}
      </div>

      <div style="margin-bottom:6px">
        <b>Draw:</b> ${escapeHTML(draw.text)}
      </div>

      ${sharedPair ? `
        <div style="background:#34302a;padding:7px;border-radius:6px;margin:7px 0">
          <b style="color:#e7bd79">SHARED BOARD PAIR</b><br>
          Everyone has at least a pair of ${NAMES[sharedPair.rank]}s.
          Your private cards contribute kickers, not the pair.
        </div>
      ` : ''}

      <div style="background:#202831;padding:9px;border-radius:6px;margin:8px 0">
        <div style="font-size:10px;color:#a9c6df">SUGGESTED ACTION AMOUNT</div>
        <div style="font-size:20px;font-weight:bold;color:#9ed2a8;margin-top:2px">
          ${escapeHTML(formatMoneyAmount(actionAmount.amount))}
        </div>
        <div style="font-size:10px;color:#aab4c0">${escapeHTML(actionAmount.label)}</div>
      </div>

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:10px 0">
        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">YOUR STACK</div>
          <b>${
            state.self?.stack === null || state.self?.stack === undefined
              ? '?'
              : state.self.stack.toLocaleString()
          }</b>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">CALL COST</div>
          <b>$${actions.callAmount.toLocaleString()}</b>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">POT</div>
          <b style="color:${state.potVerified ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(potDisplay)}
          </b>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">POT ODDS</div>
          <b style="color:${potOdds !== null ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(oddsDisplay)}
          </b>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">ESTIMATED EQUITY</div>
          <b style="color:${equity ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(equityDisplay)}
          </b>
          <div style="font-size:10px;color:#9eacba">
            ${equity ? 'vs '+equity.opponents+' random opponents' : 'Not available'}
          </div>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">TURN STATUS</div>
          <b style="color:${state.turn.status === 'YOUR TURN' ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(turnDisplay)}
          </b>
        </div>
      </div>

      <div style="margin-bottom:7px">
        <b>Available actions:</b><br>
        ${escapeHTML(actions.available.join(' · ') || 'Not detected')}
      </div>

      <button id="razers-poker-details"
        style="width:100%;padding:7px;margin-top:5px;cursor:pointer;
        background:#303d4a;color:#fff;border:1px solid #56616f;border-radius:5px">
        ${detailsOpen ? 'Hide table details ▲' : 'Show table details ▼'}
      </button>

      ${detailsOpen ? `
        <div style="margin-top:9px">
          <b>TABLE PLAYERS</b>
          <div style="margin-top:5px">${playerRows}</div>

          <hr style="border:0;border-top:1px solid #46515e;margin:10px 0">

          <b>TABLE DIAGNOSTICS</b>
          <div style="font-size:11px;color:#aab4c0;margin-top:5px">
            Game: ${escapeHTML(state.gameId || 'Not identified')}<br>
            History street: ${escapeHTML(state.street || 'Unknown')}<br>
            Self position: ${escapeHTML(state.self?.position || 'Not identified')}<br>
            Timebank: ${state.self?.timebank ?? 0}s<br>
            Raise target: ${state.actions.raiseTarget === null
              ? '?' : '$'+state.actions.raiseTarget.toLocaleString()}<br>
            Pot source: ${escapeHTML(state.potSource || 'Unknown')}<br>
            Pot text: ${escapeHTML(state.potText || 'Not found')}<br>
            Turn source: ${escapeHTML(state.turn.source || 'Unknown')}<br>
            Thinking player: ${escapeHTML(state.turn.waitingFor || 'None detected')}<br>
            Pot odds: ${escapeHTML(oddsDisplay)}<br>
            Estimated equity: ${escapeHTML(equityDisplay)}<br>
            Equity simulations: ${equity?.simulations ?? 0}<br>
            Equity model: ${escapeHTML(equity?.model || 'Unavailable')}
          </div>

          <hr style="border:0;border-top:1px solid #46515e;margin:10px 0">

          <b>POT CANDIDATES</b>
          <div style="font-size:10px;color:#aab4c0;margin-top:5px">
            ${candidateRows || 'No matching pot elements found.'}
          </div>
        </div>
      ` : ''}

      <div style="font-size:10px;color:#e7bd79;margin-top:10px">
        Equity is a Monte Carlo estimate against random opponent cards,
        not known cards or opponent betting ranges. Suggested amounts are
        estimates of total chips to commit, require verified pot/stack data,
        and are never entered automatically. No poker actions are clicked.
      </div>

      <details style="margin-top:10px">
        <summary style="padding:7px;cursor:pointer;background:#202831;color:#aab4c0;border:1px solid #46515e;border-radius:6px">
          Access &amp; update settings
        </summary>
      <div style="margin-top:10px;padding:8px;background:#202831;border-radius:6px">
        <label for="razers-poker-public-key" style="display:block;font-size:10px;color:#aab4c0;margin-bottom:4px">
          TORN PUBLIC KEY (only needed to download updates)
        </label>
        <div style="display:flex;gap:5px">
          <input id="razers-poker-public-key" type="password" autocomplete="off"
            value="${escapeHTML(getPublicKey())}" placeholder="Enter Torn Public Key"
            style="min-width:0;flex:1;padding:7px;background:#111820;color:#fff;border:1px solid #46515e;border-radius:5px">
          <button id="razers-poker-save-key" style="padding:7px;cursor:pointer">Save</button>
        </div>
        <div id="razers-poker-update-status" style="font-size:10px;color:#aab4c0;margin-top:5px">
          ${escapeHTML(updateStatus)}
        </div>
      </div>
      <div style="display:flex;gap:6px;margin-top:8px">
        <button id="razers-poker-update"
          style="flex:1;padding:7px;cursor:pointer;background:#234b35;
          color:#fff;border:1px solid #4f8b68;border-radius:5px;font-weight:bold"
          ${updateCheckInFlight ? 'disabled' : ''}>
          ${updateCheckInFlight ? 'Checking…' : (latestWorkerVersion && compareVersions(latestWorkerVersion,VERSION)>0 ? 'Update v'+escapeHTML(latestWorkerVersion) : 'Check Update')}
        </button>
        <button id="razers-poker-copy" style="flex:1;padding:7px;cursor:pointer">
          Copy diagnostics
        </button>
      </div>
      <div style="font-size:10px;color:#9eacba;margin-top:5px">
        The Public Key only verifies membership when downloading an update. It does not affect poker advice.
      </div> 
      </details>
    `;

    panel.querySelector('#razers-poker-details')
      ?.addEventListener('click',() => {
        detailsOpen = !detailsOpen;
        lastSignature = '';
        render();
      });

    panel.querySelector('#razers-poker-save-key')
      ?.addEventListener('click',() => {
        const input = panel.querySelector('#razers-poker-public-key');
        try {
          savePublicKey(input?.value || '');
          updateStatus = getPublicKey() ? 'Public Key saved on this device.' : 'Public Key cleared.';
        } catch (error) {
          updateStatus = String(error?.message || error);
        }
        lastSignature = '';
        render();
      });

    panel.querySelector('#razers-poker-update')
      ?.addEventListener('click',handleUpdateButtonClick);

    panel.querySelector('#razers-poker-copy')
      ?.addEventListener('click',() => {
        const diagnostic = {
          ...latestState,
          advisorActions:actions,
          potOdds,
          equity,
          recommendation:{
            action:advice[0],
            reason:advice[1],
            confidence:advice[2]
          },
          hand:describeHand(hand,hole,board),
          sharedPair,
          draw
        };

        const copy = JSON.stringify(diagnostic,null,2);

        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(copy).catch(() => {
            window.prompt('Copy poker diagnostics:',copy);
          });
        } else {
          window.prompt('Copy poker diagnostics:',copy);
        }
      });
  }

  // --------------------------------------------------
  // REFRESH
  // --------------------------------------------------

  function scheduleRender() {
    if (queued) return;
    queued = true;

    setTimeout(() => {
      queued = false;
      render();
    },75);
  }

  function start() {
    render();

    const bodyObserver = new MutationObserver(scheduleRender);
    bodyObserver.observe(document.body,{
      childList:true,
      subtree:true
    });

    setInterval(render,350);

    console.log('[Beaver Poker] v'+VERSION+' initialized');
    checkWorkerScriptUpdate(false);
  }

  if (document.body) {
    start();
  } else {
    document.addEventListener('DOMContentLoaded',start,{once:true});
  }

})();
 + Math.round(value).toLocaleString();
  }

  function decide(action,reason,confidence,actions) {
    if (action === 'RAISE' && !actions.hasRaise) {
      if (actions.hasCheck) action = 'CHECK';
      else if (actions.hasCall) action = 'CALL';
      else if (actions.hasFold) action = 'FOLD';
    }

    if (action === 'CALL' && !actions.hasCall) {
      if (actions.hasCheck) action = 'CHECK';
      else if (actions.hasFold) action = 'FOLD';
    }

    if (action === 'CHECK' && !actions.hasCheck) {
      if (actions.hasCall) action = 'CALL';
      else if (actions.hasFold) action = 'FOLD';
    }

    if (action === 'FOLD' && !actions.hasFold) {
      if (actions.hasCheck) action = 'CHECK';
      else if (actions.hasCall) action = 'CALL';
    }

    return [action,reason,confidence];
  }

  // --------------------------------------------------
  // POT ODDS + EQUITY DECISIONS
  // --------------------------------------------------

  function calculatePotOdds(state,actions) {
    if (!state.potVerified ||
        state.pot === null ||
        actions.callAmount === null ||
        actions.callAmount <= 0) {
      return null;
    }

    const total = state.pot + actions.callAmount;
    if (total <= 0) return null;

    return actions.callAmount/total;
  }

  function equityDecision(equity,potOdds,actions,state) {
    if (!equity || potOdds === null || !actions.hasCall) {
      return null;
    }

    const stack = getStack(state);
    const stackRatio = stack && actions.callAmount > 0
      ? actions.callAmount/stack
      : null;

    // Small safety margin for simulation noise and unknown betting ranges.
    let requiredEquity = potOdds+0.03;

    // A call committing a large portion of the stack needs more caution.
    if (stackRatio !== null && stackRatio > 0.30) {
      requiredEquity += 0.04;
    }

    const actualEquity = equity.equity;
    const edge = actualEquity-potOdds;

    if (actualEquity >= requiredEquity) {
      return decide(
        'CALL',
        'Estimated equity is '+(actualEquity*100).toFixed(1)+
        '%, above the '+(potOdds*100).toFixed(1)+
        '% break-even pot-odds threshold. Includes a safety margin for uncertainty.',
        equity.opponents >= 4 ? 'Low' : 'Medium',
        actions
      );
    }

    if (actualEquity >= potOdds && actualEquity < requiredEquity) {
      return decide(
        'FOLD',
        'Mathematically close: estimated equity is above break-even but does not clear the safety margin. Strategically marginal because opponent ranges are unknown.',
        'MARGINAL',
        actions
      );
    }

    return decide(
      'FOLD',
      'Estimated equity is '+(actualEquity*100).toFixed(1)+
      '%, below the '+(potOdds*100).toFixed(1)+
      '% break-even threshold. This is a mathematical price-based fold, not proof that the hand is beaten.',
      equity.opponents >= 4 ? 'Low' : 'Medium',
      actions
    );
  }

  function drawCallThreshold(outs,street,opponents) {
    if (!outs || outs <= 0) return 0;
    // On the flop there are two cards to come; on the turn only one.
    const unseen = street === 'Flop' ? 47 : 46;
    const rawHitChance = street === 'Flop'
      ? 1 - ((unseen-outs)/unseen)*((unseen-1-outs)/(unseen-1))
      : outs/unseen;
    // Discount for dirty/overlapping outs and the extra competition in multiway pots.
    const opponentFactor = opponents <= 1 ? 0.90 : opponents <= 3 ? 0.80 : 0.70;
    return rawHitChance * opponentFactor;
  }

  function advise(state,hand,draw,street,actions,potOdds,sharedPair,equity) {
    const call = actions.callAmount;
    const canCheck = call === 0 && actions.hasCheck;
    const facingBet = call > 0;
    const stack = getStack(state);
    const stackRatio = stack && facingBet ? call/stack : null;
    const cat = hand?.category ?? -1;
    const opponents = getActiveOpponents(state).length;
    const drawThreshold = drawCallThreshold(draw.outs,street,opponents);

    // Do not turn an incomplete control read into an automatic fold.
    // A zero call with no detected check/raise control is an unknown action
    // state, not proof that folding is the correct poker decision.
    if (call === 0 && !actions.hasCheck && !actions.hasRaise &&
        actions.hasFold) {
      return decide('WAIT',
        'No call is due, but the available controls do not confirm a check. Waiting for the action controls to finish loading rather than folding on an incomplete read.',
        'Low',actions);
    }

    // PRE-FLOP: use hand quality and price, not a blanket stack-commitment rule.
    if (street === 'Preflop') {
      const cards = (state.self?.cards || []).map(parseCard).filter(Boolean);
      if (cards.length !== 2) {
        return decide('WAIT','Hole cards have not finished loading, so the starting hand cannot be evaluated safely. Waiting instead of issuing a blind fold.','Low',actions);
      }
      const [a,b] = [...cards].sort((x,y) => y.rank-x.rank);
      const suited = a.suit === b.suit;
      const pair = a.rank === b.rank;
      const premiumPair = pair && a.rank >= 10;
      const playablePair = pair && a.rank >= 2;
      const premiumAce = a.rank === 14 && b.rank >= 11;
      const strongAce = a.rank === 14 && b.rank >= 10;
      const broadway = a.rank >= 11 && b.rank >= 10;
      const suitedAce = suited && a.rank === 14;
      const suitedConnector = suited && a.rank >= 6 && a.rank-b.rank <= 2;
      const playableSuited = suited && a.rank >= 10 && b.rank >= 8;
      const speculativeKing = suited && a.rank === 13 && b.rank >= 5;
      const speculativeGapper = suited && a.rank >= 7 && a.rank-b.rank === 3 && b.rank >= 5;
      const premium = premiumPair || premiumAce;
      const playable = playablePair || strongAce || broadway ||
        suitedAce || suitedConnector || playableSuited;
      const speculative = speculativeKing || speculativeGapper;
      const cheapPrice = potOdds !== null
        ? potOdds <= (opponents >= 4 ? 0.10 : opponents >= 2 ? 0.14 : 0.18)
        : stackRatio !== null && stackRatio <= 0.04;

      if (canCheck) {
        if (premium || ((playable || speculative) && actions.hasRaise &&
            (premiumAce || premiumPair || strongAce || broadway))) {
          return decide('RAISE','Strong starting hand with no call to face: take the initiative and build value.','Medium',actions);
        }
        return decide('CHECK','See the flop for free; preserve the pot with a hand that does not need to build it yet.','Medium',actions);
      }
      if (premium) {
        return decide('RAISE','Premium starting hand. Raise for value rather than just calling.','High',actions);
      }
      if (playable) {
        if (stackRatio !== null && stackRatio > 0.45 && !playablePair && !premiumAce) {
          return decide('FOLD','This speculative hand is too expensive relative to the remaining stack.','Medium',actions);
        }
        return decide('CALL','Playable starting hand. Continue at a sensible price; stack commitment alone is not a reason to fold.','Medium',actions);
      }
      if (speculative && cheapPrice) {
        return decide('CALL','Suited king or suited one-gapper with a cheap price: continue for its flush and straight potential, but do not pay a large raise to chase it.','Low',actions);
      }
      if (stackRatio !== null && stackRatio <= 0.04) {
        return decide('CALL','The call is very small relative to the remaining stack, so the price can justify seeing a flop.','Low',actions);
      }
      return decide('FOLD','This starting hand is outside the profitable continue range at the current price.','Medium',actions);
    }

    if (!hand) {
      if (canCheck) return decide('CHECK','No complete made hand yet; take the free card.','Low',actions);
      if (draw.outs >= 8 && potOdds !== null &&
          potOdds <= drawThreshold) {
        return decide('CALL','The draw has enough improvement potential for the verified price.','Low',actions);
      }
      return decide('FOLD','No made hand and no sufficiently priced draw.','Low',actions);
    }

    // MONSTERS: keep betting and raising for value.
    if (cat >= 7) {
      return decide(actions.hasRaise ? 'RAISE' : 'CALL',
        describeHand(hand,state.self.cards,state.community.cards)+'. Very strong hand: build the pot and charge weaker hands.','High',actions);
    }
    if (cat >= 5) {
      return decide(actions.hasRaise ? 'RAISE' : 'CALL',
        'Flush or full-house strength: play for value instead of passively checking.','High',actions);
    }
    if (cat === 4 || cat === 3) {
      if (!facingBet && actions.hasRaise) {
        return decide('RAISE','Straight or three of a kind: make a value bet while weaker hands can still pay.','High',actions);
      }
      if (facingBet && actions.hasRaise && (potOdds === null || potOdds <= 0.28)) {
        return decide('RAISE','Strong made hand: raise for value unless the price is already extreme.','Medium',actions);
      }
      if (facingBet && potOdds !== null && potOdds > 0.45) {
        return decide('FOLD','Even a strong hand needs caution when the verified call price is exceptionally high.','Medium',actions);
      }
      return decide(facingBet ? 'CALL' : 'CHECK',
        'Strong made hand. Continue; do not fold solely because the call is a large fraction of your stack.','Medium',actions);
    }
    if (cat === 2) {
      if (!facingBet && actions.hasRaise) {
        return decide('RAISE','Two pair is usually strong enough to bet for value.','High',actions);
      }
      if (facingBet && actions.hasRaise && potOdds !== null && potOdds <= 0.18) {
        return decide('RAISE','Two pair facing a manageable bet: raise for value while weaker pairs and draws can continue.','Medium',actions);
      }
      if (facingBet && potOdds !== null && potOdds > 0.40) {
        return decide('FOLD','Two pair facing an unusually expensive verified price; stronger hands are plausible. This is a strategic caution, not a certainty that you are beaten.','Medium',actions);
      }
      return decide(facingBet ? 'CALL' : 'CHECK',
        'Two pair is a strong made hand. Continue at normal prices instead of auto-folding based on stack size.','Medium',actions);
    }
    if (cat === 1 && sharedPair) {
      if (!facingBet) {
        return decide('CHECK','The pair is on the board; your private cards only improve the kickers.','Medium',actions);
      }
      if (equity && potOdds !== null && equity.equity >= potOdds + 0.04) {
        return decide('CALL','Your simulated share of the pot clears the verified price with a small margin.','Low',actions);
      }
      if (potOdds !== null && potOdds <= 0.10) {
        return decide('CALL','Shared board pair, but the call is small enough to continue for kicker value.','Low',actions);
      }
      return decide('FOLD','Shared board pair and no reliable kicker edge is established at this price.','Low',actions);
    }
    if (cat === 1) {
      const pairRank = hand.score[1];
      const boardRanks = (state.community?.cards || [])
        .map(parseCard).filter(Boolean).map(c => c.rank);
      const highestBoard = boardRanks.length ? Math.max(...boardRanks) : 0;
      const isTopPair = pairRank === highestBoard;
      const isOverpair = pairRank > highestBoard;
      const kicker = hand.score[2] || 0;
      const strongKicker = kicker >= 11;

      if (isOverpair || (isTopPair && strongKicker)) {
        if (!facingBet && actions.hasRaise) {
          return decide('RAISE',isOverpair
            ? 'Overpair: bet for value and deny free cards.'
            : 'Top pair with a strong kicker: value bet instead of checking back.','High',actions);
        }
        if (facingBet && actions.hasRaise && potOdds !== null && potOdds <= 0.12) {
          return decide('RAISE','Overpair or top pair with a strong kicker facing a small bet: raise for value and deny draws a cheap card.','Medium',actions);
        }
        if (facingBet && potOdds !== null && potOdds > 0.38) {
          return decide('FOLD','One pair facing a very expensive verified price; this is a strategic fold based on price and hand strength, not a certainty that you are beaten.','Medium',actions);
        }
        return decide(facingBet ? 'CALL' : 'CHECK',
          'Overpair or top pair with a strong kicker. Continue at ordinary prices; stack percentage alone is not a fold signal.','Medium',actions);
      }
      if (isTopPair) {
        if (!facingBet && actions.hasRaise) {
          return decide('RAISE','Top pair: make a measured value bet while weaker pairs and draws can call.','Medium',actions);
        }
        if (facingBet && potOdds !== null && potOdds <= 0.24) {
          return decide('CALL','Top pair can profitably continue against a reasonable verified price, even with a weaker kicker.','Medium',actions);
        }
        if (facingBet && potOdds !== null && potOdds <= 0.29) {
          return decide('FOLD','Close decision: the price is just outside the normal continue range for top pair with a weaker kicker. This is MARGINAL, not a high-certainty fold.','MARGINAL',actions);
        }
        if (facingBet && potOdds === null && stackRatio !== null && stackRatio <= 0.25) {
          return decide('CALL','Top pair is worth continuing with when the pot price cannot be verified and the call is moderate.','Low',actions);
        }
        return decide(facingBet ? 'FOLD' : 'CHECK',
          'Top pair with a weaker kicker: continue selectively, but avoid paying an excessive price.','Medium',actions);
      }
      if (!facingBet) {
        return decide('CHECK','Keep the pot controlled with a lower pair; take the free showdown card.','Medium',actions);
      }
      if (potOdds !== null && potOdds <= 0.14) {
        return decide('CALL','A lower pair has enough showdown value to continue at this small verified price.','Low',actions);
      }
      if (potOdds !== null && potOdds <= 0.18) {
        return decide('FOLD','Close decision with a lower pair: the price is slightly above the normal continue range. Marked marginal because board texture and opponent range are uncertain.','MARGINAL',actions);
      }
      if (draw.outs >= 8 && potOdds !== null && potOdds <= drawThreshold) {
        return decide('CALL','Pair plus draw: continue when the verified price gives the combined hand enough value.','Low',actions);
      }
      return decide('FOLD','Lower pair without a strong draw facing more than a small price. This is a strategic fold at the current price, not a claim that the opponent certainly has you beaten.','Medium',actions);
    }

    // DRAW-ONLY HANDS: call according to the immediate price; semi-bluff selectively.
    if (draw.outs >= 12) {
      if (!facingBet && actions.hasRaise && opponents <= 2) {
        return decide('RAISE','Strong combo draw in a short-handed pot: a semi-bluff can win immediately or improve.','Medium',actions);
      }
      if (!facingBet) {
        return decide('CHECK','Strong draw; take the free card in a multiway pot rather than bluffing into several players.','Medium',actions);
      }
      if (potOdds !== null && potOdds <= drawThreshold) {
        return decide('CALL','Strong draw has enough improvement potential for this street and verified price.','Medium',actions);
      }
      if (potOdds !== null && potOdds <= drawThreshold+0.04) {
        return decide('FOLD','Strong draw, but the price is just above the estimated draw threshold. This is a marginal price decision; outs may be dirty or opponent ranges stronger than random.','MARGINAL',actions);
      }
      return decide('FOLD','Strong draw, but the current call price is too high. This is a mathematical price-based fold, not proof the draw cannot win.','Medium',actions);
    }
    if (draw.outs >= 8) {
      if (!facingBet && actions.hasRaise && opponents <= 1) {
        return decide('RAISE','Good draw heads-up: mix in a semi-bluff rather than always playing passively.','Low',actions);
      }
      if (!facingBet) {
        return decide('CHECK','Take the free card with a good draw.','Medium',actions);
      }
      if (potOdds !== null && potOdds <= drawThreshold) {
        return decide('CALL','The verified price is reasonable for this draw on this street.','Low',actions);
      }
      if (potOdds !== null && potOdds <= drawThreshold+0.04) {
        return decide('FOLD','The draw is just short of the estimated price threshold. This is MARGINAL because outs and opponent ranges are uncertain.','MARGINAL',actions);
      }
      return decide('FOLD','The draw does not have enough immediate equity for this call price. This is a price-based estimate, not certainty.','Low',actions);
    }
    if (!facingBet) {
      return decide('CHECK','No made hand or strong draw: avoid a low-equity bluff and take the free card.','Low',actions);
    }
    // Random-card Monte Carlo is a guide, not a command: only use it as a
    // narrow tiebreaker for weak hands heads-up, never to overrule made hands.
    if (equity && opponents === 1 && potOdds !== null &&
        equity.equity >= potOdds + 0.08) {
      return decide('CALL','Heads-up simulation shows a meaningful equity cushion over the verified price.','Low',actions);
    }
    if (equity && opponents === 1 && potOdds !== null &&
        equity.equity >= potOdds-0.03) {
      return decide('FOLD','The random-card estimate is close to break-even but does not show a reliable edge. This is MARGINAL: opponent ranges and simulation uncertainty can change the result.','MARGINAL',actions);
    }
    return decide('FOLD','No made hand, no meaningful draw, and no clear price advantage. This is a strategic fold based on available information, not certainty.','Medium',actions);
  }

  // --------------------------------------------------
  // PANEL
  // --------------------------------------------------

  function createPanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;

    panel = document.createElement('section');
    panel.id = PANEL_ID;

    panel.style.cssText = `
      position:fixed;
      right:18px;
      top:180px;
      width:340px;
      max-height:72vh;
      overflow:auto;
      z-index:999999;
      background:#15191f;
      color:#f2f4f7;
      border:1px solid #46515e;
      border-radius:10px;
      padding:12px;
      font:13px/1.45 Arial,sans-serif;
      box-shadow:0 4px 18px #0008;
    `;

    // Drag the panel by its title bar without interfering with its controls.
    let dragState = null;

    panel.addEventListener('pointerdown',event => {
      const handle = event.target.closest('[data-razer-drag-handle]');
      if (!handle || event.button !== 0) return;

      const rect = panel.getBoundingClientRect();
      dragState = {
        pointerId:event.pointerId,
        offsetX:event.clientX-rect.left,
        offsetY:event.clientY-rect.top
      };

      panel.style.left = rect.left+'px';
      panel.style.top = rect.top+'px';
      panel.style.right = 'auto';
      panel.style.cursor = 'grabbing';
      handle.style.cursor = 'grabbing';
      try { panel.setPointerCapture(event.pointerId); } catch (_) {}
      event.preventDefault();
    });

    panel.addEventListener('pointermove',event => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;

      const maxLeft = Math.max(0,window.innerWidth-panel.offsetWidth);
      const maxTop = Math.max(0,window.innerHeight-48);
      const left = Math.min(maxLeft,Math.max(0,event.clientX-dragState.offsetX));
      const top = Math.min(maxTop,Math.max(0,event.clientY-dragState.offsetY));

      panel.style.left = left+'px';
      panel.style.top = top+'px';
    });

    const stopDragging = event => {
      if (!dragState || (event && event.pointerId !== dragState.pointerId)) return;
      const handle = panel.querySelector('[data-razer-drag-handle]');
      if (handle) handle.style.cursor = 'grab';
      panel.style.cursor = '';
      dragState = null;
    };

    panel.addEventListener('pointerup',stopDragging);
    panel.addEventListener('pointercancel',stopDragging);
    panel.addEventListener('lostpointercapture',stopDragging);

    document.body.appendChild(panel);
    return panel;
  }

  const panel = createPanel();

  function signatureFor(state,actions) {
    return JSON.stringify({
      gameId:state.gameId,
      cards:state.self?.cards,
      stack:state.self?.stack,
      board:state.community?.cards,
      opponents:(state.opponents || []).map(p => [
        p.id,p.roleOrAction,p.stack,p.folded
      ]),
      call:actions.callAmount,
      available:actions.available,
      street:state.street,
      pot:state.pot,
      turn:state.turn,
      history:state.history?.slice(-100),
      timer:state.self?.secondsRemaining
    });
  }

  function render() {
    const root = document.querySelector(ROOT_SELECTOR);

    if (root !== lastRoot) {
      lastRoot = root;

      if (observer) observer.disconnect();

      if (root) {
        observer = new MutationObserver(scheduleRender);
        observer.observe(root,{
          childList:true,
          subtree:true,
          characterData:true,
          attributes:true,
          attributeFilter:['class','aria-label','value']
        });
      }
    }

    if (!root) {
      if (panel.dataset.waiting !== '1') {
        panel.dataset.waiting = '1';
        panel.innerHTML = `
          <b>♠ Beaver Poker <span style="color:#8da6bd">v${VERSION}</span></b>
          <p style="color:#9eacba">Waiting for a poker table…</p>
        `;
      }
      latestState = null;
      return;
    }

    const state = readState();
    if (!state) return;

    latestState = state;
    window.RazersPokerState = state;

    const actions = readAdvisorActions(state,root);
    const signature = signatureFor(state,actions);

    if (signature === lastSignature && !panel.dataset.waiting) return;

    lastSignature = signature;
    delete panel.dataset.waiting;

    const hole = state.self?.cards || [];
    const board = state.community?.cards || [];
    const parsedBoard = board.map(parseCard).filter(Boolean);
    const street = streetOf(parsedBoard);

    const hand = evaluateHand(hole,board);
    const draw = analyzeDraw(hole,board);
    const sharedPair = boardPairInfo(hand,hole,board);
    const potOdds = calculatePotOdds(state,actions);
    const equity = estimateEquity(state);

    let advice;

    if (state.turn.status !== 'YOUR TURN') {
      const reason = state.turn.status === 'WAIT'
        ? 'Waiting for '+state.turn.waitingFor+'. No action is recommended while another player is thinking.'
        : 'It is not possible to confirm that it is your turn. Waiting for reliable turn information.';

      advice = ['WAIT',reason,'—'];
    } else {
      advice = advise(
        state,hand,draw,street,actions,potOdds,sharedPair,equity
      );
    }

    const players = state.opponents || [];

    const folded = players.filter(isFoldedPlayer).length;
    const active = getActiveOpponents(state).length;

    const actionColor = {
      CALL:'#8fc7f2',
      FOLD:'#f08b82',
      RAISE:'#9ed2a8',
      CHECK:'#e7bd79',
      WAIT:'#e7bd79'
    }[advice[0]] || '#ffffff';

    const playerRows = [
      state.self,
      ...players
    ].map(player => `
      <div style="padding:3px 0;border-bottom:1px solid #303943">
        <b>${escapeHTML(player.name)}</b>
        <span style="float:right">${
          player.stack === null || player.stack === undefined
            ? '?'
            : '$'+player.stack.toLocaleString()
        }</span>
        <div style="font-size:11px;color:#aab4c0">
          ${escapeHTML(player.roleOrAction || 'Status unknown')}
          ${player.position ? ' · '+escapeHTML(player.position) : ''}
        </div>
      </div>
    `).join('');

    const candidateRows = (state.potCandidates || [])
      .map(item => `
        <div style="margin:4px 0">
          <span style="color:#e7bd79">${escapeHTML(item.className)}</span>
          <br>${escapeHTML(item.text)}
        </div>
      `).join('');

    const potDisplay = state.potVerified
      ? '$'+state.pot.toLocaleString()
      : 'Unverified';

    const oddsDisplay = potOdds === null
      ? 'Unavailable'
      : (potOdds*100).toFixed(1)+'%';

    const equityDisplay = equity
      ? (equity.equity*100).toFixed(1)+'%'
      : 'Unavailable';

    const parsedHole = hole.map(parseCard).filter(Boolean);
    const bestHandDisplay = !hand && street === 'Preflop' &&
      parsedHole.length === 2 && parsedHole[0].rank === parsedHole[1].rank
        ? 'Pocket Pair — '+NAMES[parsedHole[0].rank]+'s'
        : describeHand(hand,hole,board);

    const turnDisplay = state.turn.status === 'WAIT'
      ? 'Waiting: '+state.turn.waitingFor
      : state.turn.status;

    panel.innerHTML = `
      <div data-razer-drag-handle
           title="Drag to move the poker assistant"
           style="display:flex;justify-content:space-between;align-items:center;
                  cursor:grab;user-select:none;touch-action:none;
                  margin:-3px -3px 4px;padding:3px">
        <b style="font-size:15px">♠ Beaver Poker <span style="font-size:10px;color:#8da6bd">↕ MOVE</span></b>
        <span style="font-size:11px;color:#8da6bd">v${VERSION}</span>
      </div>

      <div style="color:#9eacba;margin:5px 0 10px">
        ${escapeHTML(street)} · ${active} active opponents · ${folded} folded
      </div>

      <div style="background:#263746;border-radius:7px;padding:10px;margin-bottom:10px">
        <div style="font-size:11px;color:#a9c6df">RECOMMENDATION</div>
        <div style="font-size:23px;font-weight:bold;margin:3px 0;color:${actionColor}">
          ${escapeHTML(advice[0])}
        </div>
        ${escapeHTML(advice[1])}
        <div style="font-size:11px;color:#e7bd79;margin-top:5px">
          Confidence: ${escapeHTML(advice[2])}
        </div>
      </div>

      <div style="margin-bottom:8px">
        <b>YOUR BEST HAND</b><br>
        <span style="font-size:16px;color:#9ed2a8">
          ${escapeHTML(bestHandDisplay)}
        </span>
      </div>

      <div style="margin-bottom:6px">
        <b>Your cards:</b> ${escapeHTML(hole.join(' · ') || 'Not detected')}
      </div>

      <div style="margin-bottom:6px">
        <b>Board:</b> ${escapeHTML(board.join(' · ') || 'Not dealt')}
      </div>

      <div style="margin-bottom:6px">
        <b>Draw:</b> ${escapeHTML(draw.text)}
      </div>

      ${sharedPair ? `
        <div style="background:#34302a;padding:7px;border-radius:6px;margin:7px 0">
          <b style="color:#e7bd79">SHARED BOARD PAIR</b><br>
          Everyone has at least a pair of ${NAMES[sharedPair.rank]}s.
          Your private cards contribute kickers, not the pair.
        </div>
      ` : ''}

      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:10px 0">
        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">YOUR STACK</div>
          <b>${
            state.self?.stack === null || state.self?.stack === undefined
              ? '?'
              : state.self.stack.toLocaleString()
          }</b>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">CALL COST</div>
          <b>$${actions.callAmount.toLocaleString()}</b>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">POT</div>
          <b style="color:${state.potVerified ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(potDisplay)}
          </b>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">POT ODDS</div>
          <b style="color:${potOdds !== null ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(oddsDisplay)}
          </b>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">ESTIMATED EQUITY</div>
          <b style="color:${equity ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(equityDisplay)}
          </b>
          <div style="font-size:10px;color:#9eacba">
            ${equity ? 'vs '+equity.opponents+' random opponents' : 'Not available'}
          </div>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">TURN STATUS</div>
          <b style="color:${state.turn.status === 'YOUR TURN' ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(turnDisplay)}
          </b>
        </div>
      </div>

      <div style="margin-bottom:7px">
        <b>Available actions:</b><br>
        ${escapeHTML(actions.available.join(' · ') || 'Not detected')}
      </div>

      <button id="razers-poker-details"
        style="width:100%;padding:7px;margin-top:5px;cursor:pointer;
        background:#303d4a;color:#fff;border:1px solid #56616f;border-radius:5px">
        ${detailsOpen ? 'Hide table details ▲' : 'Show table details ▼'}
      </button>

      ${detailsOpen ? `
        <div style="margin-top:9px">
          <b>TABLE PLAYERS</b>
          <div style="margin-top:5px">${playerRows}</div>

          <hr style="border:0;border-top:1px solid #46515e;margin:10px 0">

          <b>TABLE DIAGNOSTICS</b>
          <div style="font-size:11px;color:#aab4c0;margin-top:5px">
            Game: ${escapeHTML(state.gameId || 'Not identified')}<br>
            History street: ${escapeHTML(state.street || 'Unknown')}<br>
            Self position: ${escapeHTML(state.self?.position || 'Not identified')}<br>
            Timebank: ${state.self?.timebank ?? 0}s<br>
            Raise target: ${state.actions.raiseTarget === null
              ? '?' : '$'+state.actions.raiseTarget.toLocaleString()}<br>
            Pot source: ${escapeHTML(state.potSource || 'Unknown')}<br>
            Pot text: ${escapeHTML(state.potText || 'Not found')}<br>
            Turn source: ${escapeHTML(state.turn.source || 'Unknown')}<br>
            Thinking player: ${escapeHTML(state.turn.waitingFor || 'None detected')}<br>
            Pot odds: ${escapeHTML(oddsDisplay)}<br>
            Estimated equity: ${escapeHTML(equityDisplay)}<br>
            Equity simulations: ${equity?.simulations ?? 0}<br>
            Equity model: ${escapeHTML(equity?.model || 'Unavailable')}
          </div>

          <hr style="border:0;border-top:1px solid #46515e;margin:10px 0">

          <b>POT CANDIDATES</b>
          <div style="font-size:10px;color:#aab4c0;margin-top:5px">
            ${candidateRows || 'No matching pot elements found.'}
          </div>
        </div>
      ` : ''}

      <div style="font-size:10px;color:#e7bd79;margin-top:10px">
        Equity is a Monte Carlo estimate against random opponent cards,
        not known cards or opponent betting ranges. Pot-odds decisions
        require a verified pot and call amount. No poker actions are clicked.
      </div>

      <details style="margin-top:10px">
        <summary style="padding:7px;cursor:pointer;background:#202831;color:#aab4c0;border:1px solid #46515e;border-radius:6px">
          Access &amp; update settings
        </summary>
      <div style="margin-top:10px;padding:8px;background:#202831;border-radius:6px">
        <label for="razers-poker-public-key" style="display:block;font-size:10px;color:#aab4c0;margin-bottom:4px">
          TORN PUBLIC KEY (only needed to download updates)
        </label>
        <div style="display:flex;gap:5px">
          <input id="razers-poker-public-key" type="password" autocomplete="off"
            value="${escapeHTML(getPublicKey())}" placeholder="Enter Torn Public Key"
            style="min-width:0;flex:1;padding:7px;background:#111820;color:#fff;border:1px solid #46515e;border-radius:5px">
          <button id="razers-poker-save-key" style="padding:7px;cursor:pointer">Save</button>
        </div>
        <div id="razers-poker-update-status" style="font-size:10px;color:#aab4c0;margin-top:5px">
          ${escapeHTML(updateStatus)}
        </div>
      </div>
      <div style="display:flex;gap:6px;margin-top:8px">
        <button id="razers-poker-update"
          style="flex:1;padding:7px;cursor:pointer;background:#234b35;
          color:#fff;border:1px solid #4f8b68;border-radius:5px;font-weight:bold"
          ${updateCheckInFlight ? 'disabled' : ''}>
          ${updateCheckInFlight ? 'Checking…' : (latestWorkerVersion && compareVersions(latestWorkerVersion,VERSION)>0 ? 'Update v'+escapeHTML(latestWorkerVersion) : 'Check Update')}
        </button>
        <button id="razers-poker-copy" style="flex:1;padding:7px;cursor:pointer">
          Copy diagnostics
        </button>
      </div>
      <div style="font-size:10px;color:#9eacba;margin-top:5px">
        The Public Key only verifies membership when downloading an update. It does not affect poker advice.
      </div> 
      </details>
    `;

    panel.querySelector('#razers-poker-details')
      ?.addEventListener('click',() => {
        detailsOpen = !detailsOpen;
        lastSignature = '';
        render();
      });

    panel.querySelector('#razers-poker-save-key')
      ?.addEventListener('click',() => {
        const input = panel.querySelector('#razers-poker-public-key');
        try {
          savePublicKey(input?.value || '');
          updateStatus = getPublicKey() ? 'Public Key saved on this device.' : 'Public Key cleared.';
        } catch (error) {
          updateStatus = String(error?.message || error);
        }
        lastSignature = '';
        render();
      });

    panel.querySelector('#razers-poker-update')
      ?.addEventListener('click',handleUpdateButtonClick);

    panel.querySelector('#razers-poker-copy')
      ?.addEventListener('click',() => {
        const diagnostic = {
          ...latestState,
          advisorActions:actions,
          potOdds,
          equity,
          recommendation:{
            action:advice[0],
            reason:advice[1],
            confidence:advice[2]
          },
          hand:describeHand(hand,hole,board),
          sharedPair,
          draw
        };

        const copy = JSON.stringify(diagnostic,null,2);

        if (navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(copy).catch(() => {
            window.prompt('Copy poker diagnostics:',copy);
          });
        } else {
          window.prompt('Copy poker diagnostics:',copy);
        }
      });
  }

  // --------------------------------------------------
  // REFRESH
  // --------------------------------------------------

  function scheduleRender() {
    if (queued) return;
    queued = true;

    setTimeout(() => {
      queued = false;
      render();
    },75);
  }

  function start() {
    render();

    const bodyObserver = new MutationObserver(scheduleRender);
    bodyObserver.observe(document.body,{
      childList:true,
      subtree:true
    });

    setInterval(render,350);

    console.log('[Beaver Poker] v'+VERSION+' initialized');
    checkWorkerScriptUpdate(false);
  }

  if (document.body) {
    start();
  } else {
    document.addEventListener('DOMContentLoaded',start,{once:true});
  }

})();
