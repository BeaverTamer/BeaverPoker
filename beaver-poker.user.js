
// ==UserScript==
// @name         Beaver Poker
// @namespace    RazersPoker
// @version      0.10.31
// @description  Unified read-only Torn Texas Hold'em reader and advisor
// @match        https://www.torn.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @connect      tornproxy.thebeavertamer.workers.dev
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  if (window.__RAZERS_POKER_ASSISTANT_01031) return;
  window.__RAZERS_POKER_ASSISTANT_01031 = true;

  const VERSION = '0.10.31';
  const SELF_ID = '4447419';
  const SELF_NAME = 'BeaverTamer';
  const ROOT_SELECTOR = '.holdemWrapper___LdvNu';
  const PANEL_ID = 'razers-poker-assistant';
  const KEY_PANEL_LAYOUT = 'beaver_poker_panel_layout_v1';
  const EQUITY_SIMULATIONS = 32;
  const WORKER_BASE_URL = 'https://tornproxy.thebeavertamer.workers.dev';
  const KEY_PUBLIC = 'razers_poker_public_key';
  let latestWorkerVersion = '';
  let updateCheckInFlight = false;
  let updateCheckPromise = null;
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
  let settingsOpen = false;
  let latestState = null;
  let equityCacheKey = '';
  let equityCacheValue = null;
  let equityPendingKey = '';
  let equityJobToken = 0;
  let lastObservedHistoryKey = '';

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
  const KEY_HAND_LOG = 'beaver_poker_hand_logs_v1';
  const MAX_HAND_LOGS = 60;
  const MAX_HAND_SNAPSHOTS = 24;
  const MAX_HAND_LOG_BYTES = 600000;
  let handLogDatabaseCache = null;
  let handLogPersistTimer = null;

  function loadHandLogDatabase() {
    if(handLogDatabaseCache)return handLogDatabaseCache;
    const value=GM_getValue(KEY_HAND_LOG,null);
    handLogDatabaseCache=(!value||typeof value!=='object'||Number(value.schema)!==1)
      ? {schema:1,hands:[],stats:{recordedHands:0,recordedSnapshots:0,lastRecordedAt:null}}
      : {schema:1,hands:Array.isArray(value.hands)?value.hands.slice(-MAX_HAND_LOGS):[],stats:{recordedHands:Number(value.stats?.recordedHands)||0,recordedSnapshots:Number(value.stats?.recordedSnapshots)||0,lastRecordedAt:value.stats?.lastRecordedAt||null}};
    return handLogDatabaseCache;
  }

  function flushHandLogSave() {
    if(handLogPersistTimer!==null){clearTimeout(handLogPersistTimer);handLogPersistTimer=null;}
    if(handLogDatabaseCache)GM_setValue(KEY_HAND_LOG,handLogDatabaseCache);
  }

  function scheduleHandLogSave() {
    if(handLogPersistTimer!==null)return;
    handLogPersistTimer=setTimeout(()=>{handLogPersistTimer=null;if(handLogDatabaseCache)GM_setValue(KEY_HAND_LOG,handLogDatabaseCache);},600);
  }

  function handLogDetails() {
    const db=loadHandLogDatabase();
    return {hands:db.hands.length,snapshots:db.hands.reduce((n,h)=>n+(Array.isArray(h.snapshots)?h.snapshots.length:0),0),recordedHands:db.stats.recordedHands,recordedSnapshots:db.stats.recordedSnapshots,lastRecordedAt:db.stats.lastRecordedAt};
  }

  function recordHandSnapshot(state,decision) {
    if(!state?.gameId)return false;
    const db=loadHandLogDatabase();
    const handId=String(state.gameId);
    const now=new Date().toISOString();
    const players=[...(state.self?[state.self]:[]),...(state.opponents||[])].filter(Boolean).map(p=>({id:p.id||null,name:p.name||'Unknown',stack:p.stack??null,position:p.position||null,roleOrAction:p.roleOrAction||null,folded:!!p.folded,allIn:!!p.allIn}));
    const history=String(state.history||'').slice(-16000);
    const snapshot={at:now,street:state.street||null,holeCards:(state.self?.cards||[]).slice(),board:(state.community?.cards||[]).slice(),pot:state.pot??null,potVerified:!!state.potVerified,selfStack:state.self?.stack??null,players,turn:state.turn?{...state.turn}:null,availableActions:(state.actions?.available||[]).slice(),callAmount:state.actions?.callAmount??null,raiseTarget:state.actions?.raiseTarget??null,recommendation:decision?.recommendation||null,potOdds:decision?.potOdds??null,equity:decision?.equity?{equity:decision.equity.equity,confidenceLow:decision.equity.confidenceLow,confidenceHigh:decision.equity.confidenceHigh,simulations:decision.equity.simulations,model:decision.equity.model}:null,handDescription:decision?.handDescription||null};
    const snapshotKey=historyHash(JSON.stringify({history,street:snapshot.street,holeCards:snapshot.holeCards,board:snapshot.board,pot:snapshot.pot,selfStack:snapshot.selfStack,players:snapshot.players,turn:snapshot.turn,availableActions:snapshot.availableActions,callAmount:snapshot.callAmount,raiseTarget:snapshot.raiseTarget,recommendation:snapshot.recommendation,potOdds:snapshot.potOdds,equity:snapshot.equity}));
    let hand=db.hands.find(item=>String(item.handId)===handId);
    if(!hand){hand={handId,startedAt:now,updatedAt:now,history,table:{},snapshots:[]};db.hands.push(hand);db.stats.recordedHands++;}
    hand.updatedAt=now;hand.history=history;hand.table={players:players.map(p=>({id:p.id,name:p.name,position:p.position})),selfId:state.self?.id||null};
    if(!Array.isArray(hand.snapshots))hand.snapshots=[];
    if(!hand.snapshots.some(item=>item.key===snapshotKey)){
      hand.snapshots.push({key:snapshotKey,...snapshot});
      if(hand.snapshots.length>MAX_HAND_SNAPSHOTS)hand.snapshots=hand.snapshots.slice(-MAX_HAND_SNAPSHOTS);
      db.stats.recordedSnapshots++;
    } else { return true; }
    db.hands=db.hands.slice(-MAX_HAND_LOGS);db.stats.lastRecordedAt=now;
    while(JSON.stringify(db).length>MAX_HAND_LOG_BYTES&&db.hands.length>1)db.hands.shift();
    scheduleHandLogSave();return true;
  }

  function exportHandLogs() {
    flushHandLogSave();
    const db=loadHandLogDatabase();const payload={exportedAt:new Date().toISOString(),application:'Beaver Poker',version:VERSION,...db};
    const blob=new Blob([JSON.stringify(payload,null,2)],{type:'application/json'});const url=URL.createObjectURL(blob);const link=document.createElement('a');
    link.href=url;link.download='beaver-poker-hand-logs-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json';document.body.appendChild(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
    return handLogDetails();
  }

  const KEY_OPPONENT_DB = 'beaver_poker_opponent_db_v1';
  const MAX_STORED_EVENTS = 2400;
  const MAX_STORED_GAMES_PER_PLAYER = 160;

  function loadOpponentDatabase() {
    const value=GM_getValue(KEY_OPPONENT_DB,null);
    if(!value||typeof value!=='object'||![1,2].includes(Number(value.schema)))return {schema:2,players:{},eventIds:[],stats:{parsedEvents:0,lastScanAt:null,lastGameId:null}};
    return {schema:2,players:value.players&&typeof value.players==='object'?value.players:{},eventIds:Array.isArray(value.eventIds)?value.eventIds.slice(-MAX_STORED_EVENTS):[],stats:{parsedEvents:Number(value.stats?.parsedEvents)||0,lastScanAt:value.stats?.lastScanAt||null,lastGameId:value.stats?.lastGameId||null}};
  }

  function saveOpponentDatabase(database) { GM_setValue(KEY_OPPONENT_DB,database); }

  function historyHash(value) {
    let hash=2166136261;const input=String(value||'');
    for(let i=0;i<input.length;i++){hash^=input.charCodeAt(i);hash=Math.imul(hash,16777619);}
    return (hash>>>0).toString(36);
  }

  function normalizeHistoryLine(value) {
    return clean(String(value||'').replace(/^\s*(?:[-•]\s*)+/,'').replace(/[*`]/g,''));
  }

  function classifyObservedAction(line,name) {
    if(!name)return null;
    const normalized=normalizeHistoryLine(line);
    const escapedName=String(name).replace(/[.*+?^$()|[\]\\]/g,'\\$&');
    const match=normalized.match(new RegExp('^'+escapedName+'(?:\\s+|\\s*[:—-]\\s*)'+
      '(folded|folds|fold|checked|checks|check|called|calls|call|bet|bets|raised|raises|raise|went\\s+all[- ]in|is\\s+all[- ]in|all[- ]in|shoved|shoves)'+
      '(?:\\s+(?:to\\s+)?\\$?([\\d,.]+\\s*[KMB]?))?(?:\\s|$)','i'));
    if(!match)return null;
    const word=match[1].toLowerCase();
    const action=/fold/.test(word)?'fold':/check/.test(word)?'check':/call/.test(word)?'call':/bet/.test(word)?'bet':/rais/.test(word)?'raise':'all-in';
    return {action,amount:match[2]?money(match[2]):null};
  }

  function observeOpponentHistory(state) {
    if(!state?.gameId||!state.history||!Array.isArray(state.opponents))return;
    const database=loadOpponentDatabase();
    const knownPlayers=new Map();
    for(const player of state.opponents){if(!player?.name||player.name==='Unknown')continue;const identity=String(player.id||player.name).toLowerCase();knownPlayers.set(identity,{...player,identity});}
    if(!knownPlayers.size)return;
    let street='preflop';const lines=String(state.history).split(/\r?\n/);const newEvents=[];
    const knownEventIds=new Set(database.eventIds);
    for(let index=0;index<lines.length;index++){
      const line=normalizeHistoryLine(lines[index]);if(!line)continue;
      const marker=line.match(/^(?:the\s+)?(preflop|flop|turn|river)\b/i);
      if(marker){street=marker[1].toLowerCase();continue;}
      for(const player of knownPlayers.values()){
        const observed=classifyObservedAction(line,player.name);if(!observed)continue;
        const eventId='v2|'+String(state.gameId)+'|'+index+'|'+street+'|'+player.identity+'|'+historyHash(line);
        const legacyEventId=String(state.gameId)+'|'+index+'|'+player.identity+'|'+observed.action;
        if(knownEventIds.has(eventId)||knownEventIds.has(legacyEventId))continue;
        knownEventIds.add(eventId);database.eventIds.push(eventId);newEvents.push({player,identity:player.identity,observed,street,gameId:String(state.gameId)});
      }
    }
    if(!newEvents.length)return;
    for(const event of newEvents){
      const {player,identity,observed,street:actionStreet,gameId}=event;const key=String(identity);
      const profile=database.players[key]||{id:player.id||null,name:player.name,hands:[],handsObserved:0,actions:{preflop:{},flop:{},turn:{},river:{}},totalActions:0,lastSeen:null,positionSamples:{}};
      profile.name=player.name;profile.id=player.id||profile.id||null;profile.lastSeen=new Date().toISOString();
      profile.totalActions=(Number(profile.totalActions)||0)+1;profile.hands=Array.isArray(profile.hands)?profile.hands:[];
      profile.handsObserved=Number(profile.handsObserved)||profile.hands.length;
      profile.actions=profile.actions||{preflop:{},flop:{},turn:{},river:{}};profile.actions[actionStreet]=profile.actions[actionStreet]||{};
      profile.actions[actionStreet][observed.action]=(Number(profile.actions[actionStreet][observed.action])||0)+1;
      if(!profile.hands.includes(gameId)){
        profile.hands.push(gameId);profile.handsObserved++;
        if(profile.hands.length>MAX_STORED_GAMES_PER_PLAYER)profile.hands.shift();
        if(player.position){profile.positionSamples=profile.positionSamples||{};const p=String(player.position);profile.positionSamples[p]=(Number(profile.positionSamples[p])||0)+1;}
      }
      database.players[key]=profile;
    }
    database.eventIds=database.eventIds.slice(-MAX_STORED_EVENTS);database.stats=database.stats||{};
    database.stats.parsedEvents=(Number(database.stats.parsedEvents)||0)+newEvents.length;database.stats.lastScanAt=new Date().toISOString();database.stats.lastGameId=String(state.gameId);
    saveOpponentDatabase(database);
  }

  function opponentDatabaseDetails() {
    const database=loadOpponentDatabase();const profiles=Object.values(database.players);
    return {opponents:profiles.length,hands:profiles.reduce((n,p)=>n+(Number(p.handsObserved)||p.hands?.length||0),0),actions:profiles.reduce((n,p)=>n+(Number(p.totalActions)||0),0),parsedEvents:Number(database.stats?.parsedEvents)||0,lastScanAt:database.stats?.lastScanAt||null};
  }

  function opponentDatabaseSummary() {
    const d=opponentDatabaseDetails();return d.opponents+' opponents · '+d.hands+' observed player-hands · '+d.actions+' actions · local device only';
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

  function checkWorkerScriptUpdate(showFeedback = true) {
    if (updateCheckPromise) return updateCheckPromise;

    updateCheckInFlight = true;
    updateStatus = 'Checking Worker version…';
    render(true);

    updateCheckPromise = new Promise((resolve,reject) => {
      GM_xmlhttpRequest({
        method:'GET',
        url:WORKER_BASE_URL + '/poker/version?t=' + Date.now(),
        timeout:12000,
        headers:{'Accept':'application/json','Cache-Control':'no-cache'},
        onload:response => {
          if (response.status < 200 || response.status >= 300) {
            return reject(new Error('Worker version check returned HTTP ' + response.status));
          }
          try {
            const meta = response.responseText ? JSON.parse(response.responseText) : null;
            const version = String(meta?.version || '').trim();
            if (!/^\d+(?:\.\d+){1,3}$/.test(version)) {
              return reject(new Error('Worker returned an invalid Poker version.'));
            }
            latestWorkerVersion = version;
            updateStatus = compareVersions(version,VERSION) > 0
              ? 'Update v' + version + ' available.'
              : 'Up to date (v' + VERSION + ').';
            resolve(version);
          } catch (error) {
            reject(error);
          }
        },
        onerror:() => reject(new Error('Worker version check network error.')),
        ontimeout:() => reject(new Error('Worker check timed out after 12 seconds.'))
      });
    }).catch(error => {
      updateStatus = 'Update check failed: ' + String(error?.message || error);
      if (!showFeedback) console.warn('[Beaver Poker] ' + updateStatus);
      return '';
    }).finally(() => {
      updateCheckInFlight = false;
      updateCheckPromise = null;
      render(true);
    });

    return updateCheckPromise;
  }

  function workerScriptInstallerUrl() {
    const key = getPublicKey();
    if (!/^[A-Za-z0-9]{16,32}$/.test(key)) return '';
    return WORKER_BASE_URL + '/poker/script.user.js?key=' +
      encodeURIComponent(key) + '&t=' + Date.now();
  }

  function openWorkerScriptInstaller() {
    const url = workerScriptInstallerUrl();
    if (!url) {
      updateStatus = 'Save a valid Torn Public Key first.';
      lastSignature = '';
      render();
      return false;
    }
    try {
      // Tampermonkey's tab API is more reliable than window.open on mobile.
      // It avoids creating an about:blank tab that can be popup-blocked.
      if (typeof GM_openInTab === 'function') {
        GM_openInTab(url,{active:true,insert:true,setParent:true});
      } else {
        // Last-resort fallback: navigate this tab instead of failing silently.
        window.location.assign(url);
      }
      updateStatus = 'Opening the verified Worker installer for v' +
        (latestWorkerVersion || VERSION) + '…';
      lastSignature = '';
      render();
      return true;
    } catch (error) {
      updateStatus = 'Could not open the installer: ' +
        String(error?.message || error) + '. Try opening the installer link directly.';
      lastSignature = '';
      render();
      return false;
    }
  }

  async function handleUpdateButtonClick() {
    if (latestWorkerVersion && compareVersions(latestWorkerVersion,VERSION) > 0) {
      openWorkerScriptInstaller();
      return;
    }
    const version = await checkWorkerScriptUpdate(true);
    if (version && compareVersions(version,VERSION) > 0) {
      openWorkerScriptInstaller();
    }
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
      allIn:/\ball[\s-]?in\b|\bshov(?:e|ed|ing)\b/i.test(rawText),
      active:[...element.classList].some(c => c.includes('active')),
      folded:[...element.classList].some(c => c.includes('folded')) ||
        /\bfold(?:ed)?\b/i.test(roleOrAction),
      cards:isSelf ? getCardLabels(element.querySelector('.hand___X2Hus')) : [],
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
      /^CALL(?:\s+ALL[\s-]?IN)?\s+\$?[\d,.]+[KMB]?\b/.test(x)
    );

    const raiseButton = labels.find(x => /^(?:RAISE|BET)(?:\s|$)/.test(x));
    const allInButton = labels.find(x => /\bALL[\s-]?IN\b/.test(x));
    const checkButton = labels.find(x => /^CHECK(?:\s|$)/.test(x));
    const foldButton = labels.find(x => /^FOLD(?:\s|$)/.test(x));

    const callMatch = callButton?.match(
      /^CALL(?:\s+ALL[\s-]?IN)?\s+(\$?[\d,.]+[KMB]?)/
    );

    const input = root.querySelector(
      'input.input-money:not([type="hidden"])'
    );
    const sizingPresets = labels.some(x => /^(?:MIN|MAX|POT|1\/2|3\/4)$/.test(x));
    const hasSizingControls = !!input && sizingPresets;

    const callAmount = callMatch
      ? money(callMatch[1])
      : null;

    return {
      available:labels,
      callAmount,
      raiseTarget:input ? money(input.value) : null,
      hasCall:!!callButton,
      hasCheck:!!checkButton,
      hasRaise:!!raiseButton || !!allInButton || hasSizingControls,
      hasFold:!!foldButton,
      callButton:callButton || null,
      raiseButton:raiseButton || allInButton || (hasSizingControls ? 'BET SIZING CONTROLS' : null),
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

    const lateJoiners = [...currentGameHistory.matchAll(/^(.+?)\s+joined the table\s*$/gim)]
      .map(match => clean(match[1]).toLowerCase());

    return {currentGameId,street,currentGameHistory,lateJoiners};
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
      history:history.currentGameHistory,
      lateJoiners:history.lateJoiners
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
    const cleanDrawOuts = combinedOuts.size;
    const flushOuts = flushCards.size;
    const straightOuts = straightCards.size;

    // Overcards are additional improvement paths on the flop. They are not
    // treated as clean winning outs: discount them heavily because a pair
    // can still lose to an opponent's made hand or a later redraw.
    const boardHigh = Math.max(...parsedBoard.map(c => c.rank));
    const holeRanks = [...new Set(parsedHole.map(c => c.rank)
      .filter(rank => rank > boardHigh))];
    // Build actual overcard candidates and exclude cards already counted
    // as flush or straight outs. One physical card can only be one out.
    const overcardCards = new Set();
    for (const rank of holeRanks) {
      for (const suit of ['hearts','diamonds','clubs','spades']) {
        const key = rank+'-'+suit;
        if (!known.has(key) && !combinedOuts.has(key)) {
          overcardCards.add(key);
        }
      }
    }
    const overcardOuts = overcardCards.size;
    const effectiveOuts = cleanDrawOuts +
      (parsedBoard.length === 3 ? overcardOuts * 0.35 : 0);
    const descriptions = [];

    if (flushOuts) descriptions.push('Flush draw ('+flushOuts+' outs)');
    if (straightOuts) descriptions.push('Straight draw ('+straightOuts+' outs)');
    if (overcardOuts && parsedBoard.length === 3) {
      descriptions.push('Overcards ('+overcardOuts+' potential outs, discounted)');
    }

    return {
      text:descriptions.join(' · ') || 'No active flush, straight, or overcard improvement detected',
      outs:effectiveOuts,
      cleanDrawOuts,
      overcardOuts,
      flushOuts,
      straightOuts,
      uniqueOuts:cleanDrawOuts,
      overlappingOuts:flushOuts+straightOuts-cleanDrawOuts
    };
  }

  function streetOf(board) {
    if (board.length >= 5) return 'River';
    if (board.length === 4) return 'Turn';
    if (board.length === 3) return 'Flop';
    if (board.length === 0) return 'Preflop';
    return 'Waiting for flop';
  }

  function analyzeBoardTexture(board) {
    const cards=(board||[]).map(parseCard).filter(Boolean);
    if(!cards.length)return{paired:false,monotone:false,twoTone:false,connected:false,highCards:0,wetness:0,label:'No community cards'};
    const ranks=cards.map(c=>c.rank).sort((a,b)=>b-a),counts={},suits={};
    ranks.forEach(r=>counts[r]=(counts[r]||0)+1);cards.forEach(c=>suits[c.suit]=(suits[c.suit]||0)+1);
    const paired=Object.values(counts).some(n=>n>=2),monotone=Object.values(suits).some(n=>n>=3),twoTone=Object.values(suits).some(n=>n===2);
    const unique=[...new Set(ranks)],aceLow=unique.includes(14)?[...unique,1]:unique;let bestRun=1;
    for(let start=1;start<=10;start++)bestRun=Math.max(bestRun,[start,start+1,start+2,start+3,start+4].filter(v=>aceLow.includes(v)).length);
    const connected=bestRun>=3,highCards=ranks.filter(r=>r>=11).length;
    const wetness=Math.max(0,Math.min(5,(monotone?2:twoTone?1:0)+(connected?2:bestRun===2?1:0)+(paired?-1:0)+(highCards>=2?1:0)));
    const parts=[];if(paired)parts.push('paired');if(monotone)parts.push('three-flush');else if(twoTone)parts.push('two-tone');if(connected)parts.push('connected');if(!parts.length)parts.push('dry');
    return{paired,monotone,twoTone,connected,highCards,wetness,label:parts.join(' · '),maxRun:bestRun};
  }

  function inferOpponentAction(player,state) {
    const name=String(player?.name||'').trim().toLowerCase();
    const history=String(state?.history||'');
    let action='';

    // Match the exact actor at the beginning of a history line. Substring
    // matching can confuse similarly named players (e.g. "Ann" and
    // "Joanne") and import the wrong player's all-in/raise into this range.
    if(name){
      const lines=history.split(/\r?\n/);
      for(let i=lines.length-1;i>=0;i--){
        const event=parseHistoryActionLine(lines[i]);
        if(event && event.name.toLowerCase()===name){
          action=event.action;
          break;
        }
      }
    }

    // Live seat status is the fallback when the history has not yet recorded
    // the action or the player joined after the hand began.
    if(!action){
      const status=String(player?.roleOrAction||'').toLowerCase();
      action=/\ball[\s-]?in\b|\bshov(?:e|ed|ing)\b/.test(status)?'all-in':
        /rais/.test(status)?'raise':
        /bet/.test(status)?'bet':
        /call/.test(status)?'call':
        /check/.test(status)?'check':'unknown';
    }
    return action;
  }

  function getOpponentTendencies(player,board) {
    const identity=String(player?.id||player?.name||'').toLowerCase();
    if(!identity)return {aggression:0.25,confidence:0,observations:0};
    const profile=loadOpponentDatabase().players[identity];
    const street=streetOf(board||[]).toLowerCase();
    const counts=profile?.actions?.[street]||{};
    const observations=Object.values(counts).reduce((sum,value)=>sum+(Number(value)||0),0);
    const aggressive=(Number(counts.bet)||0)+(Number(counts.raise)||0)+(Number(counts['all-in'])||0);
    if(!observations)return {aggression:0.25,confidence:0,observations:0};
    // A Beta-style prior keeps a handful of observations from defining a player.
    // Prior: 4 aggressive actions in 16 opportunities (25% baseline).
    const observedRate=(aggressive+4)/(observations+16);
    const confidence=observations/(observations+16);
    const aggression=0.25+(observedRate-0.25)*confidence;
    return {aggression,confidence,observations};
  }

  function opponentHandWeight(hole,board,action,state,player) {
    // A range-likelihood model, not a claim that an action reveals one hand.
    // Keep plausible bluffs and draws in aggressive ranges, with likelihood
    // adjusted for the street and the strength of the candidate holding.
    const hand = board.length >= 3 ? evaluateHand(hole,board) : null;
    const street = streetOf(board);
    const draw = board.length >= 3 && board.length < 5
      ? analyzeDraw(hole,board)
      : {outs:0,flushOuts:0,straightOuts:0};

    let strength = 0.75;
    let made = 0;
    if (hand) {
      const categoryBase = [0.34,0.78,1.35,2.25,3.05,4.1,5.5,7.2,9.0];
      const rank = hand.score?.[1] || 0;
      made = categoryBase[hand.category] * (0.88 + rank/85);
      strength = made;
    } else if (hole.length === 2) {
      const [a,b] = [...hole].sort((x,y) => y.rank-x.rank);
      const pair = a.rank === b.rank;
      const gap = a.rank-b.rank;
      const highCard = a.rank >= 14 ? 1.65 : a.rank >= 13 ? 1.35 : a.rank >= 11 ? 1.12 : 0.82;
      strength = pair
        ? 1.45 + a.rank/8
        : highCard * (a.suit === b.suit ? 1.22 : 1) *
          (gap <= 1 ? 1.16 : gap === 2 ? 1.08 : gap >= 5 ? 0.78 : 1) *
          (b.rank >= 10 ? 1.12 : 1);
    }

    const hasPairOrBetter = !!hand && hand.category >= 1;
    const strongMade = !!hand && hand.category >= 2;
    const drawOuts = draw.outs || 0;
    const tendencies=getOpponentTendencies(player,board);
    const aggressionLift=Math.max(0.65,Math.min(1.65,1+(tendencies.aggression-0.25)*2.2));

    if (action === 'all-in') {
      const madeFactor = strongMade ? 3.0 : hasPairOrBetter ? 1.55 : 0.22;
      const drawFactor = street === 'River' ? 0.12 :
        drawOuts >= 12 ? 1.55 : drawOuts >= 8 ? 1.25 : 0.75;
      const bluffAdjustment=1+(aggressionLift-1)*0.60;
      strength *= Math.max(madeFactor*(1-(aggressionLift-1)*0.06),drawFactor*bluffAdjustment);
    } else if (action === 'raise' || action === 'bet') {
      const madeFactor = strongMade ? (street === 'River' ? 5.2 : 2.35) :
        hasPairOrBetter ? 1.35 : (street === 'River' ? 0.10 : 0.48);
      const drawFactor = street === 'River' ? 0.10 :
        drawOuts >= 12 ? (street === 'Flop' ? 1.85 : 1.55) :
        drawOuts >= 8 ? 1.45 : 0.72;
      // More frequent aggressors retain more bluffs/draws in their raising range;
      // infrequent aggressors are weighted toward made hands. Small samples shrink
      // toward the neutral prior, so one unusual hand cannot label a player.
      const bluffAdjustment=aggressionLift;
      const madeAdjustment=1-(aggressionLift-1)*0.12;
      strength *= Math.max(madeFactor*madeAdjustment,drawFactor*bluffAdjustment);
    } else if (action === 'call') {
      const madeFactor = strongMade ? 1.7 : hasPairOrBetter ? 1.3 : 0.68;
      const drawFactor = drawOuts >= 12 ? 1.55 : drawOuts >= 8 ? 1.35 : 0.72;
      strength *= Math.max(madeFactor,drawFactor);
    } else if (action === 'check') {
      // A check can contain traps, showdown hands, and draws.
      strength *= strongMade ? 1.18 : hasPairOrBetter ? 1.08 :
        drawOuts >= 8 ? 1.16 : 0.92;
    }

    if (player?.allIn && action !== 'all-in') strength *= 1.35;
    return Math.max(0.04,Math.min(30,strength));
  }

  // --------------------------------------------------
  // OPPONENT COUNT + MONTE CARLO EQUITY
  // --------------------------------------------------

  function isFoldedPlayer(player) {
    const status = String(player?.roleOrAction || '').toLowerCase();

    return player?.folded ||
      status === 'fold' ||
      status === 'folded' ||
      status.includes('sitting out') ||
      status.includes('waiting bb') ||
      status.includes('waiting big blind');
  }

  function getActiveOpponents(state) {
    const lateJoiners = new Set((state.lateJoiners || []).map(name => String(name).toLowerCase()));
    return (state.opponents || []).filter(player =>
      player && !isFoldedPlayer(player) &&
      !lateJoiners.has(String(player.name || '').toLowerCase())
    );
  }

  function getAllInOpponents(state) {
    return getActiveOpponents(state).filter(player =>
      player.allIn || inferOpponentAction(player,state)==='all-in'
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

  async function estimateEquity(state,shouldCancel = () => false) {
    const hole=(state.self?.cards||[]).map(parseCard).filter(Boolean);
    const board=(state.community?.cards||[]).map(parseCard).filter(Boolean);
    const opponents=getActiveOpponents(state);
    if(hole.length!==2||board.length>5||opponents.length<1||opponents.length>9)return null;
    const excluded=new Set();
    for(const c of [...hole,...board]){
      const key=c.rank+'-'+c.suit;
      if(excluded.has(key))return null;
      excluded.add(key);
    }
    const missingBoard=5-board.length;
    if(opponents.length*2+missingBoard>52-excluded.size)return null;
    const profiles=opponents.map(player=>({player,action:inferOpponentAction(player,state)}));

    // Keep opponent-range preparation bounded. Evaluating every possible
    // two-card holding for every opponent on each decision was a major CPU
    // hotspot. A small weighted candidate pool is sufficient for a live hint.
    const baseDeck=makeDeck(excluded);
    const candidateRanges=profiles.map(profile=>{
      const candidates=[];
      const poolSize=Math.min(48,Math.max(0,baseDeck.length*(baseDeck.length-1)/2));
      for(let sample=0;sample<poolSize;sample++){
        const i=Math.floor(Math.random()*baseDeck.length);
        let j=Math.floor(Math.random()*(baseDeck.length-1));
        if(j>=i)j++;
        const first=baseDeck[i],second=baseDeck[j];
        candidates.push({
          first,second,
          firstKey:first.rank+'-'+first.suit,
          secondKey:second.rank+'-'+second.suit,
          weight:opponentHandWeight([first,second],board,profile.action,state,profile.player)
        });
      }
      return candidates;
    });

    let shares=0,shareSquares=0,wins=0,ties=0,completed=0;
    const simulations=Math.min(EQUITY_SIMULATIONS,32);
    for(let sim=0;sim<simulations;sim++){
      if(sim>0 && sim%10===0){
        await new Promise(resolve=>setTimeout(resolve,0));
        if(shouldCancel())return null;
      }
      const deck=shuffle(baseDeck.slice());
      const available=new Set(deck.map(c=>c.rank+'-'+c.suit));
      const opponentHands=[];
      let valid=true;
      for(const candidates of candidateRanges){
        let totalWeight=0;
        for(const candidate of candidates){
          if(available.has(candidate.firstKey)&&available.has(candidate.secondKey)){
            totalWeight+=candidate.weight;
          }
        }
        if(!(totalWeight>0)){valid=false;break;}
        let target=Math.random()*totalWeight;
        let chosen=null;
        for(const candidate of candidates){
          if(!available.has(candidate.firstKey)||!available.has(candidate.secondKey))continue;
          target-=candidate.weight;
          if(target<=0){chosen=candidate;break;}
        }
        if(!chosen){
          for(let i=candidates.length-1;i>=0;i--){
            const candidate=candidates[i];
            if(available.has(candidate.firstKey)&&available.has(candidate.secondKey)){
              chosen=candidate;break;
            }
          }
        }
        if(!chosen){valid=false;break;}
        opponentHands.push([chosen.first,chosen.second]);
        available.delete(chosen.firstKey);
        available.delete(chosen.secondKey);
      }
      if(!valid)continue;
      const remaining=deck.filter(c=>available.has(c.rank+'-'+c.suit));
      if(remaining.length<missingBoard)continue;
      shuffle(remaining);
      const runout=[...board,...remaining.slice(0,missingBoard)];
      const hero=evaluateHand(hole,runout);
      if(!hero)continue;
      let bestScore=hero.score,winners=1,heroBest=true;
      for(const opp of opponentHands){
        const hand=evaluateHand(opp,runout);
        if(!hand)continue;
        const result=compare(hand.score,bestScore);
        if(result>0){bestScore=hand.score;winners=1;heroBest=false;}
        else if(result===0)winners++;
      }
      let simShare=0;
      if(heroBest){
        if(winners===1){wins++;simShare=1;}
        else{ties++;simShare=1/winners;}
      }
      shares+=simShare;
      shareSquares+=simShare*simShare;
      completed++;
    }
    if(!completed)return null;
    const equity=shares/completed;
    const variance=Math.max(0,(shareSquares/completed)-equity*equity);
    const standardError=Math.sqrt(variance/completed);
    return{
      equity,
      standardError,
      confidenceLow:Math.max(0,equity-1.96*standardError),
      confidenceHigh:Math.min(1,equity+1.96*standardError),
      outrightWinRate:wins/completed,
      tieRate:ties/completed,
      opponents:opponents.length,
      simulations:completed,
      model:'Sampled weighted opponent ranges (32-run, lightweight estimate)',
      profiles:profiles.map((profile,index)=>({
        name:profile.player.name,
        action:profile.action,
        candidateHands:candidateRanges[index].length
      }))
    };
  }
  // --------------------------------------------------
  // ADVISOR ACTIONS
  // --------------------------------------------------

  function readAdvisorActions(state) {
    // Reuse readState's visible-control scan instead of querying the same
    // buttons and forcing layout a second time on every refresh.
    const source = state?.actions || {};
    const callAmount = money(source.callAmount);
    return {
      callAmount:callAmount === null ? 0 : Math.max(0,callAmount),
      hasCall:!!source.hasCall,
      hasCheck:!!source.hasCheck,
      hasRaise:!!source.hasRaise,
      hasFold:!!source.hasFold,
      available:Array.isArray(source.available) ? source.available : []
    };
  }

  function getStack(state) {
    const parsed = money(state.self?.stack);
    return parsed === null ? null : parsed;
  }

  // Advisory sizing only: this never edits the game's input or submits a bet.
  function suggestedActionAmount(state,hand,draw,street,actions,advice,equity,texture) {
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

    const category=hand?.category??-1,opponents=getActiveOpponents(state).length,eq=Number(equity?.equity);
    let fraction=category>=7?0.78:category>=5?0.72:category>=3?0.62:category===2?0.52:category===1?0.38:draw?.outs>=12?0.48:draw?.outs>=8?0.38:0.30;
    if(texture?.wetness>=3)fraction+=category>=2?0.12:-0.08;if(opponents>=3)fraction-=0.10;
    if(Number.isFinite(eq)){if(eq>=0.78)fraction+=0.12;else if(eq>=0.62)fraction+=0.05;else if(eq<0.42)fraction-=0.12;}
    fraction=Math.max(0.20,Math.min(0.90,fraction));const raisePart=Math.max(call*2,(state.pot+call)*fraction),amount=call>0?call+raisePart:state.pot*fraction;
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
      : '$' + Math.round(value).toLocaleString();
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

    // If the requested call exceeds our remaining stack, only our effective
    // stack can be matched. Any excess belongs to a side-pot calculation.
    const stack = getStack(state);
    const effectiveCall = stack !== null
      ? Math.min(actions.callAmount,stack)
      : actions.callAmount;
    const total = state.pot + effectiveCall;
    if (total <= 0) return null;

    return effectiveCall/total;
  }

  function equityDecision(equity,potOdds,actions,state) {
    if (!equity || potOdds === null || !actions.hasCall) {
      return null;
    }

    const stack = getStack(state);
    const stackRatio = stack && actions.callAmount > 0
      ? actions.callAmount/stack
      : null;

    // Keep a modest edge for simulation noise without stacking an excessive
    // fixed penalty on top of pot odds. The displayed interval is sampling-only;
    // opponent-range uncertainty is not captured by this calculation.
    const samplingMargin = Number.isFinite(equity.standardError)
      ? 1.96 * equity.standardError : 0.04;
    let requiredEquity = potOdds + Math.max(0.025,samplingMargin*0.75+0.015);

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
        '% break-even threshold after a modest sampling-uncertainty buffer. Opponent-range uncertainty is not included in the interval.',
        equity.opponents >= 4 ? 'Low' : 'Medium',
        actions
      );
    }

    if (actualEquity >= potOdds && actualEquity < requiredEquity) {
      return decide(
        'FOLD',
        'Mathematically close: estimated equity is above break-even but does not clear the conservative edge threshold. This is a close, model-sensitive decision; opponent ranges are not calibrated.',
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
    const boundedOuts = Math.min(20,Math.max(0,outs));
    const rawHitChance = street === 'Flop'
      ? 1 - ((unseen-boundedOuts)/unseen)*
          ((unseen-1-boundedOuts)/(unseen-1))
      : boundedOuts/unseen;
    // Outs already exclude overlap. Apply a modest safety haircut for dirty
    // outs, but do not arbitrarily reduce the chance of improving just because
    // more opponents remain; multiway risk belongs in range/equity evaluation.
    const dirtyOutFactor = opponents >= 4 ? 0.84 : opponents >= 2 ? 0.88 : 0.92;
    return rawHitChance * dirtyOutFactor;
  }

  function parseHistoryActionLine(rawLine) {
    const line = normalizeHistoryLine(rawLine);
    if (!line) return null;
    const match = line.match(/^(.+?)\s+(folded|folds|fold|checked|checks|check|called|calls|call|bet|bets|raised|raises|raise|went\s+all[- ]in|is\s+all[- ]in|all[- ]in|shoved|shoves)(?:\s+(?:to\s+)?\$?([\d,.]+\s*[KMB]?))?(?:\s|$)/i);
    if (!match) return null;
    const word = match[2].toLowerCase();
    const action = /fold/.test(word) ? 'fold' :
      /check/.test(word) ? 'check' :
      /call/.test(word) ? 'call' :
      /bet/.test(word) ? 'bet' :
      /rais/.test(word) ? 'raise' : 'all-in';
    return {name:clean(match[1]),action,amount:match[3] ? money(match[3]) : null};
  }

  function getRiverAggressionContext(state) {
    const lines = String(state?.history || '').split(/\r?\n/);
    let street = 'preflop';
    const riverEvents = [];
    const aggressors = new Map();
    const participants = new Set();
    let sawRiverBet = false;
    let raiseAfterBet = false;

    // Parse the hand history itself, not the live roster. A player can be
    // missing from the DOM roster while their action remains in the hand log.
    for (const rawLine of lines) {
      const line = normalizeHistoryLine(rawLine);
      if (!line) continue;
      const marker = line.match(/^(?:the\s+)?(preflop|flop|turn|river)\b/i);
      if (marker) {
        street = marker[1].toLowerCase();
        continue;
      }
      if (street !== 'river') continue;

      const event = parseHistoryActionLine(line);
      if (!event) continue;
      const isSelf = event.name.toLowerCase() === SELF_NAME.toLowerCase();
      if (event.action === 'bet') sawRiverBet = true;
      if (isSelf) continue;
      riverEvents.push(event);
      if (event.action !== 'fold' && event.action !== 'check') {
        participants.add(event.name.toLowerCase());
      }
      if (event.action === 'bet') {
        aggressors.set(event.name.toLowerCase(), event);
      } else if (event.action === 'raise' || event.action === 'all-in') {
        if (sawRiverBet) raiseAfterBet = true;
        aggressors.set(event.name.toLowerCase(), event);
      }
    }

    const boardTexture = analyzeBoardTexture(state?.community?.cards || []);
    const raisers = riverEvents.filter(event =>
      event.action === 'raise' || event.action === 'all-in'
    );
    const betters = riverEvents.filter(event => event.action === 'bet');
    return {
      riverEvents,
      aggressors:[...aggressors.values()],
      raisers,
      betters,
      raiseAfterBet,
      pairedBoard:!!boardTexture.paired,
      multiwayPressure:participants.size >= 2 && raisers.length > 0
    };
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
    const boardTexture = analyzeBoardTexture(state.community?.cards || []);
    const allInOpponents = getAllInOpponents(state).length;

    const riverAggression = street === 'River'
      ? getRiverAggressionContext(state)
      : {aggressors:[],raisers:[],betters:[],raiseAfterBet:false,pairedBoard:false,multiwayPressure:false};

    // Critical river protection: paired board + bet/raise sequence + multiple
    // opponents is too risky for two pair or weaker. The heuristic simulation
    // cannot overrule this history-based warning.
    const severeRiverPressure = street === 'River' &&
      riverAggression.pairedBoard &&
      riverAggression.raiseAfterBet &&
      riverAggression.raisers.length > 0;

    if (severeRiverPressure && facingBet && cat <= 2) {
      const names = [...new Set(riverAggression.aggressors.map(item => item.name))].join(', ');
      if (actions.hasFold) {
        return decide('FOLD',
          'HIGH-RISK RIVER: the board is paired and the hand history shows a bet followed by a raise from multiple opponents (' + (names || 'opponents') + '). Two pair or weaker is not safe enough to continue in this multiway line. The opponent model is heuristic; preserve the stack.',
          'High',actions);
      }
      return decide('WAIT',
        'HIGH-RISK RIVER: a paired board and multiway bet/raise sequence were detected, but the fold control is not confirmed. Waiting for the action controls rather than suggesting a call or raise.',
        'High',actions);
    }

    if (severeRiverPressure && !facingBet && !canCheck) {
      return decide('WAIT',
        'HIGH-RISK RIVER: the hand history shows a paired board and multiway bet/raise sequence, but the current call/fold controls are not confirmed. Waiting for a reliable action read.',
        'High',actions);
    }

    // An all-in is a separate decision: use the estimated opponent range and
    // effective call price instead of applying ordinary bet-size heuristics.
    // If the pot/equity read is incomplete, wait rather than inventing odds.
    if (facingBet && allInOpponents > 0) {
      if (!equity || potOdds === null || !actions.hasCall) {
        return decide('WAIT','An opponent is all-in. Waiting for verified pot/call controls and a usable equity estimate; side-pot amounts may not be fully observable. Ordinary raise heuristics are disabled in this spot.','Low',actions);
      }
      const allInDecision = equityDecision(equity,potOdds,actions,state);
      if (allInDecision) {
        allInDecision[1] = 'Facing an all-in: ' + allInDecision[1] + ' Opponent range is heuristic; side pots can change the effective price.';
        return allInDecision;
      }
      return decide('WAIT','An opponent is all-in, but the call decision could not be validated. Waiting rather than falling through to an ordinary raise recommendation.','Low',actions);
    }

    // Other river raises still require a strict margin; the interval only
    // captures simulation noise, not uncertainty in the opponent model.
    if (facingBet && riverAggression.raisers.length > 0 && cat <= 3) {
      const requiredRiverEquity = cat === 3 ? 0.82 : cat === 2 ? 0.76 : 0.80;
      const verifiedStrongCall = equity && potOdds !== null &&
        equity.equity >= Math.max(potOdds + 0.16, requiredRiverEquity) &&
        equity.confidenceLow > potOdds;
      if (verifiedStrongCall) {
        return decide('CALL', 'A river raise is detected in the hand history. The estimate clears a strict equity threshold at a verified price; do not re-raise. Opponent ranges remain heuristic.', 'Low',actions);
      }
      if (actions.hasFold) {
        return decide('FOLD', 'A river raise is detected in the hand history. Two pair or weaker does not clear the conservative river-raise threshold with a sampling margin. Preserve the stack; the opponent model is not calibrated.', 'Medium',actions);
      }
      return decide('WAIT', 'A river raise is detected, but the fold control is not confirmed. Waiting rather than recommending a speculative call.', 'Low',actions);
    }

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
    if (cat === 4 && street === 'River' && facingBet &&
        riverAggression.raisers.length > 0) {
      const straightHighCard = Number(hand.score?.[1] || 0);
      const vulnerableStraight = straightHighCard <= 11;
      const multiway = getActiveOpponents(state).length >= 2 ||
        riverAggression.multiwayPressure;
      if (vulnerableStraight && multiway) {
        if (potOdds !== null && potOdds <= 0.30) {
          return decide('CALL',
            'Lower-end straight facing a river raise in a multiway pot. Do not re-raise for value: higher straights are possible, so continue only at a controlled price.',
            'Low',actions);
        }
        return decide('FOLD',
          'Lower-end straight facing a river raise in a multiway pot. Higher straights are possible and the price is not small enough to justify continuing.',
          'Medium',actions);
      }
      if (actions.hasFold) {
        return decide('CALL',
          'A river raise is already present. Do not re-raise with a straight without a verified range advantage; call only if the price is reasonable.',
          'Low',actions);
      }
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
      // If both pair ranks are already paired on the board, this is a
      // board-made two-pair hand. Our hole cards only supply the kicker;
      // do not mislabel it as personal two-pair value or auto-bet it.
      const boardRankCounts = {};
      (state.community?.cards || []).map(parseCard).filter(Boolean)
        .forEach(card => {
          boardRankCounts[card.rank] = (boardRankCounts[card.rank] || 0) + 1;
        });
      const boardSuppliesBothPairs =
        (boardRankCounts[hand.score[1]] || 0) >= 2 &&
        (boardRankCounts[hand.score[2]] || 0) >= 2;

      if (boardSuppliesBothPairs) {
        if (!facingBet) {
          return decide('CHECK',
            'Both pair ranks are already on the board. Your private cards only supply the kicker; this is not a value-betting two-pair hand.',
            'High',actions);
        }
        if (equity && potOdds !== null && equity.equity >= potOdds + 0.05) {
          return decide('CALL',
            'The board supplies both pairs. Continue only because the estimated showdown share clears the verified price; do not raise for value.',
            'Low',actions);
        }
        if (potOdds !== null && potOdds <= 0.06) {
          return decide('CALL',
            'The board supplies both pairs. The call is exceptionally small, so continue cautiously for kicker value.',
            'Low',actions);
        }
        return decide('FOLD',
          'The board supplies both pairs and your hole cards only provide a kicker. Without a verified price and clear equity edge, do not inflate the pot.',
          'Medium',actions);
      }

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
      // A shared board pair does not erase a real draw. Evaluate the draw
      // before defaulting to a kicker-only fold; multiway equity is noisy.
      if (draw.outs >= 8 && potOdds !== null && potOdds <= drawThreshold) {
        return decide('CALL','Shared board pair, but the flush/straight draw has enough improvement potential for this verified price. The draw outs may be dirty multiway.','Low',actions);
      }
      if (draw.outs >= 8 && potOdds !== null && potOdds <= drawThreshold + 0.04) {
        return decide('FOLD','Shared board pair with a draw: the price is just above the discounted draw threshold. This is marginal because outs and opponent ranges are uncertain.','MARGINAL',actions);
      }
      if (equity && potOdds !== null && equity.equity >= potOdds + 0.04) {
        return decide('CALL','Your simulated share of the pot clears the verified price with a small margin.','Low',actions);
      }
      if (potOdds !== null && potOdds <= 0.10) {
        return decide('CALL','Shared board pair, but the call is small enough to continue for kicker value.','Low',actions);
      }
      return decide('FOLD','Shared board pair and no reliable kicker or draw edge is established at this price.','Low',actions);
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
        const valueRaiseThreshold = opponents <= 1 ? 0.68 : opponents <= 3 ? 0.76 : 0.82;
        const raisePriceLimit = boardTexture.wetness >= 3 ? 0.24 : 0.18;
        if (facingBet && actions.hasRaise && potOdds !== null && potOdds <= raisePriceLimit &&
            (!equity || equity.equity >= valueRaiseThreshold)) {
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
        if (facingBet && potOdds !== null &&
            (potOdds <= 0.24 || (equity && equity.equity >= potOdds + 0.08))) {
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
      if (potOdds !== null && (potOdds <= 0.14 || (equity && opponents === 1 && equity.equity >= potOdds + 0.12))) {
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
    if (panel) {
      // A previous userscript version may have left its panel in the DOM.
      // Bind the updater to that existing panel instead of returning it inert.
      if (!panel.__razersPokerUpdateClickBound01017) {
        panel.__razersPokerUpdateClickBound01017 = true;
        panel.addEventListener('click',event => {
          const updateButton = event.target?.closest?.('#razers-poker-update');
          if (!updateButton || !panel.contains(updateButton)) return;
          event.preventDefault();
          event.stopPropagation();
          handleUpdateButtonClick();
        });
      }
      return panel;
    }

    panel = document.createElement('section');
    panel.id = PANEL_ID;

    panel.style.cssText = `
      position:fixed;
      right:18px;
      top:180px;
      width:310px;
      min-width:280px;
      min-height:220px;
      max-width:90vw;
      max-height:85vh;
      resize:both;
      overflow:auto;
      box-sizing:border-box;
      z-index:999999;
      background:#15191f;
      color:#f2f4f7;
      border:1px solid #46515e;
      border-radius:10px;
      padding:12px;
      font:13px/1.45 Arial,sans-serif;
      box-shadow:0 4px 18px #0008;
    `;

    // Restore the panel's desktop geometry from this browser's userscript storage.
    // Coordinates are clamped to the current viewport so a display change cannot
    // leave the panel stranded off-screen.
    let savedLayout = null;
    try {
      const value = GM_getValue(KEY_PANEL_LAYOUT, null);
      if (value && typeof value === 'object') savedLayout = value;
    } catch (_) {}

    const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
    const savedWidth = Number(savedLayout?.width);
    const savedHeight = Number(savedLayout?.height);
    const savedLeft = Number(savedLayout?.left);
    const savedTop = Number(savedLayout?.top);
    if (Number.isFinite(savedWidth) && savedWidth >= 280) {
      panel.style.width = clamp(savedWidth, 280, Math.max(280, window.innerWidth - 12)) + 'px';
    }
    if (Number.isFinite(savedHeight) && savedHeight >= 220) {
      panel.style.height = clamp(savedHeight, 220, Math.max(220, window.innerHeight - 12)) + 'px';
    }
    if (Number.isFinite(savedLeft) && Number.isFinite(savedTop)) {
      const width = panel.getBoundingClientRect().width || 310;
      const height = panel.getBoundingClientRect().height || 220;
      panel.style.left = clamp(savedLeft, 0, Math.max(0, window.innerWidth - width)) + 'px';
      panel.style.top = clamp(savedTop, 0, Math.max(0, window.innerHeight - Math.min(height, 48))) + 'px';
      panel.style.right = 'auto';
    }

    const savePanelLayout = () => {
      const rect = panel.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const layout = {
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        height: panel.style.height ? Math.round(rect.height) : null
      };
      try { GM_setValue(KEY_PANEL_LAYOUT, layout); } catch (_) {}
    };

    // Mobile layout: compact bottom panel by default, expandable on demand.
    const mobileStyle = document.createElement('style');
    mobileStyle.id = 'razers-poker-mobile-style';
    mobileStyle.textContent = `
      @media (max-width: 900px) {
        #razers-poker-assistant { display:flex!important; flex-direction:column!important; }\n        #razers-poker-assistant [data-mobile-keep="amount"], #razers-poker-assistant [data-mobile-keep="grid"] { order:1; }\n        #razers-poker-assistant [data-mobile-keep="recommendation"] { order:2; }\n        #razers-poker-assistant [data-mobile-bottom-info] { order:4; }
        #razers-poker-assistant { left:6px!important; right:6px!important; top:auto!important; bottom:6px!important; width:auto!important; min-width:0!important; min-height:0!important; max-width:none!important; max-height:34vh!important; resize:none!important; padding:8px!important; border-radius:9px!important; font-size:12px!important; line-height:1.35!important; overflow:auto!important; }
        #razers-poker-assistant[data-mobile-expanded="1"] { max-height:72vh!important; }
        #razers-poker-assistant [data-mobile-keep] { display:block!important; }
        #razers-poker-assistant [data-mobile-keep="grid"] { display:grid!important; }
        #razers-poker-assistant [data-mobile-extra] { display:none!important; }
        #razers-poker-assistant[data-mobile-expanded="1"] [data-mobile-extra] { display:block!important; }
        #razers-poker-assistant [data-razer-drag-handle] { margin:-2px -2px 4px!important; padding:2px!important; }
        #razers-poker-assistant [data-mobile-toggle] { display:inline-flex; align-items:center; justify-content:center; min-height:32px; padding:4px 10px; border:1px solid #56616f; border-radius:6px; background:#303d4a; color:#fff; font-weight:bold; font-size:12px; }
        #razers-poker-assistant [data-mobile-keep="amount"] { padding:5px!important; margin:3px 0!important; }\n        #razers-poker-assistant [data-mobile-keep="amount"] > div:nth-child(2) { font-size:17px!important; line-height:1.15!important; }\n        #razers-poker-assistant [data-mobile-keep="amount"] > div:nth-child(3) { font-size:9px!important; }\n        #razers-poker-assistant [data-mobile-keep="grid"] { gap:3px!important; margin:4px 0 6px!important; }\n        #razers-poker-assistant [data-mobile-keep="grid"] > div { padding:4px!important; font-size:11px!important; }\n        #razers-poker-assistant [data-mobile-keep="grid"] > div > div { font-size:9px!important; }\n        #razers-poker-assistant [data-mobile-keep="recommendation"] { padding:6px!important; margin-bottom:5px!important; font-size:11px!important; }\n        #razers-poker-assistant [data-mobile-keep="recommendation"] > div:nth-child(2) { font-size:18px!important; }\n        #razers-poker-assistant [data-mobile-keep="recommendation"] > div:last-child { font-size:9px!important; }\n        #razers-poker-assistant [data-mobile-bottom-info] { font-size:9px!important; line-height:1.25!important; }\n        #razers-poker-assistant [data-mobile-keep="recommendation"] { padding:7px!important; margin-bottom:6px!important; }
        #razers-poker-assistant [data-mobile-keep="amount"] { padding:6px!important; margin:5px 0!important; }
        #razers-poker-assistant [data-mobile-keep="grid"] { gap:4px!important; margin:5px 0!important; }
        #razers-poker-assistant [data-mobile-keep="grid"] > div { padding:5px!important; min-width:0; overflow-wrap:anywhere; }
      }
    `;
    if (!document.getElementById(mobileStyle.id)) document.head.appendChild(mobileStyle);

    // Drag the panel by its title bar without interfering with its controls.
    let dragState = null;

    // Keep the updater click handler on the panel itself. The poker
    // display is rebuilt frequently, so a listener attached to a button
    // inside panel.innerHTML can otherwise be discarded during a refresh.
    panel.__razersPokerUpdateClickBound01017 = true;
    panel.addEventListener('click',event => {
      const updateButton = event.target?.closest?.('#razers-poker-update');
      if (!updateButton || !panel.contains(updateButton)) return;
      event.preventDefault();
      event.stopPropagation();
      handleUpdateButtonClick();
    });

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
      savePanelLayout();
    };

    panel.addEventListener('pointerup',stopDragging);
    panel.addEventListener('pointercancel',stopDragging);
    panel.addEventListener('lostpointercapture',stopDragging);

    document.body.appendChild(panel);

    // Native resize handles update the saved dimensions. Debounce writes so
    // dragging the resize corner does not cause excessive storage operations.
    let layoutSaveTimer = null;
    if (typeof ResizeObserver !== 'undefined') {
      const resizeObserver = new ResizeObserver(() => {
        if (layoutSaveTimer) clearTimeout(layoutSaveTimer);
        layoutSaveTimer = setTimeout(() => {
          layoutSaveTimer = null;
          savePanelLayout();
        }, 250);
      });
      resizeObserver.observe(panel);
      panel.__razersPokerResizeObserver = resizeObserver;
    }

    window.addEventListener('resize', () => {
      const rect = panel.getBoundingClientRect();
      const left = clamp(rect.left, 0, Math.max(0, window.innerWidth - rect.width));
      const top = clamp(rect.top, 0, Math.max(0, window.innerHeight - Math.min(rect.height, 48)));
      panel.style.left = left + 'px';
      panel.style.top = top + 'px';
      panel.style.right = 'auto';
      savePanelLayout();
    }, { passive:true });

    return panel;
  }

  const panel = window.__BEAVER_POKER_TEST_MODE__ ? {} : createPanel();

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
      history:state.history?.slice(-100)
    });
  }

  function isPokerPage() {
    return location.pathname === '/page.php' &&
      new URLSearchParams(location.search).get('sid') === 'holdem';
  }

  function render(force = false) {
    // The advisor is only relevant on Torn's Hold'em page. Keep it hidden
    // everywhere else instead of showing a permanent "Waiting for a table".
    const onPokerPage = isPokerPage();
    panel.style.display = onPokerPage ? '' : 'none';
    if (!onPokerPage) {
      latestState = null;
      if (observer) observer.disconnect();
      observer = null;
      lastRoot = null;
      return;
    }

    const existingSettings = panel.querySelector('#razers-poker-settings');
    if (existingSettings) settingsOpen = existingSettings.open;

    const root = document.querySelector(ROOT_SELECTOR);

    if (root !== lastRoot) {
      lastRoot = root;

      if (observer) observer.disconnect();

      if (root) {
        observer = new MutationObserver(scheduleRender);
        // Torn updates cards, turn text and button availability in-place.
        // Watch only relevant mutation classes; avoid layout/class churn.
        observer.observe(root,{
          childList:true,
          characterData:true,
          attributes:true,
          attributeFilter:['aria-label','disabled','aria-disabled'],
          subtree:true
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
      equityJobToken++;
      equityPendingKey='';
      equityCacheKey='';
      equityCacheValue=null;
      lastObservedHistoryKey='';
      return;
    }

    const state = readState();
    if (!state) return;

    latestState = state;
    window.RazersPokerState = state;
    const observedHistoryKey = String(state.gameId||'')+'|'+String(state.history||'');
    if(observedHistoryKey!==lastObservedHistoryKey){
      lastObservedHistoryKey=observedHistoryKey;
      observeOpponentHistory(state);
    }

    const actions = readAdvisorActions(state);
    const signature = signatureFor(state,actions);

    if (signature === lastSignature && !panel.dataset.waiting && !force) return;

    lastSignature = signature;
    if(equityPendingKey && equityPendingKey!==signature){equityJobToken++;equityPendingKey='';}
    delete panel.dataset.waiting;

    const hole = state.self?.cards || [];
    const board = state.community?.cards || [];
    const parsedBoard = board.map(parseCard).filter(Boolean);
    const street = streetOf(parsedBoard);

    const hand = evaluateHand(hole,board);
    const draw = analyzeDraw(hole,board);
    const sharedPair = boardPairInfo(hand,hole,board);
    const potOdds = calculatePotOdds(state,actions);

    // A shove is the one situation where a quick equity estimate is essential
    // to the decision. Run the bounded 32-sample estimate automatically only
    // when the hero must respond to an all-in and verified pot odds are present.
    // Ordinary hands remain simulation-free for mobile performance.
    const facingAllIn = actions.callAmount > 0 && getAllInOpponents(state).length > 0;
    if (state.turn.status === 'YOUR TURN' && facingAllIn && potOdds !== null &&
        equityCacheKey !== signature && equityPendingKey !== signature) {
      equityPendingKey = signature;
      const jobToken = ++equityJobToken;
      estimateEquity(state,() => jobToken !== equityJobToken).then(result => {
        if (jobToken !== equityJobToken) return;
        equityCacheKey = signature;
        equityCacheValue = result;
        equityPendingKey = '';
        render(true);
      }).catch(error => {
        if (jobToken !== equityJobToken) return;
        equityCacheKey = signature;
        equityCacheValue = null;
        equityPendingKey = '';
        console.warn('[Beaver Poker] Automatic all-in estimate failed:',error);
        render(true);
      });
    }

    const equity = equityCacheKey===signature ? equityCacheValue : null;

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

    recordHandSnapshot(state,{recommendation:{action:advice[0],reason:advice[1],confidence:advice[2]},potOdds,equity,handDescription:describeHand(hand,hole,board)});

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
      ? (equity.equity*100).toFixed(1)+'% ('+(equity.confidenceLow*100).toFixed(1)+'–'+(equity.confidenceHigh*100).toFixed(1)+'% sampling-only interval)'
      : (equityPendingKey===signature ? 'Calculating…' : 'Not calculated');
    const texture = analyzeBoardTexture(board);
    const actionAmount = suggestedActionAmount(
      state,hand,draw,street,actions,advice,equity,texture
    );
    // When the suggested total equals the amount required to call, show
    // the action rather than repeating the same dollar amount.
    const callCommitment = Math.min(
      Math.max(0,Number(actions.callAmount)||0),
      getStack(state) ?? Math.max(0,Number(actions.callAmount)||0)
    );
    const actionAmountDisplay = actions.hasCall && callCommitment > 0 &&
      actionAmount.amount !== null &&
      Math.round(actionAmount.amount) === Math.round(callCommitment)
        ? 'CALL'
        : formatMoneyAmount(actionAmount.amount);

    const parsedHole = hole.map(parseCard).filter(Boolean);
    const bestHandDisplay = !hand && street === 'Preflop' &&
      parsedHole.length === 2 && parsedHole[0].rank === parsedHole[1].rank
        ? 'Pocket Pair — '+NAMES[parsedHole[0].rank]+'s'
        : describeHand(hand,hole,board);

    const turnDisplay = state.turn.status === 'WAIT'
      ? 'Waiting: '+state.turn.waitingFor
      : state.turn.status;

    panel.innerHTML = `
      <div data-razer-drag-handle data-mobile-keep
           title="Drag to move the poker assistant"
           style="display:flex;justify-content:space-between;align-items:center;
                  cursor:grab;user-select:none;touch-action:none;
                  margin:-3px -3px 4px;padding:3px">
        <b style="font-size:15px">♠ Beaver Poker <span style="font-size:10px;color:#8da6bd">↕</span></b>
        <span style="display:flex;align-items:center;gap:7px"><button type="button" data-mobile-toggle aria-expanded="false">More</button><span style="font-size:11px;color:#8da6bd">v${VERSION}</span></span>
      </div>


      <div data-mobile-keep="amount" style="background:#202831;padding:9px;border-radius:6px;margin:8px 0">
        <div style="font-size:10px;color:#a9c6df">SUGGESTED ACTION AMOUNT</div>
        <div style="font-size:20px;font-weight:bold;color:#9ed2a8;margin-top:2px">
          ${escapeHTML(actionAmountDisplay)}
        </div>
        <div style="font-size:10px;color:#aab4c0">${escapeHTML(actionAmount.label)}</div>
      </div>

      <div data-mobile-keep="grid" style="display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:10px 0">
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
          <div title="Monte Carlo estimate of your chance to win or tie at showdown. It uses action-weighted heuristic opponent ranges, not known cards or verified player-specific ranges." style="font-size:10px;color:#9eacba;cursor:help">ESTIMATED EQUITY ⓘ</div>
          <b style="color:${equity ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(equityDisplay)}
          </b>
          <button type="button" id="razers-poker-calc-equity"
            ${state.turn.status!=='YOUR TURN'||equity||equityPendingKey===signature?'disabled':''}
            style="display:block;margin-top:5px;padding:4px 6px;font-size:10px;cursor:pointer">
            ${equityPendingKey===signature?'Calculating…':equity?'Refresh estimate':'Calculate (optional)'}
          </button>
        </div>

        <div style="background:#202831;padding:7px;border-radius:6px">
          <div style="font-size:10px;color:#9eacba">TURN STATUS</div>
          <b style="color:${state.turn.status === 'YOUR TURN' ? '#9ed2a8' : '#e7bd79'}">
            ${escapeHTML(turnDisplay)}
          </b>
        </div>
      </div>



      <div data-mobile-keep="recommendation" style="background:#263746;border-radius:7px;padding:8px;margin-bottom:7px">
        <div style="font-size:11px;color:#a9c6df">RECOMMENDATION</div>
        <div style="font-size:20px;font-weight:bold;margin:1px 0;color:${actionColor}">
          ${escapeHTML(advice[0])}
        </div>
        ${escapeHTML(advice[1])}
        <div style="font-size:10px;color:#e7bd79;margin-top:3px">
          Confidence: ${escapeHTML(advice[2])}
        </div>
      </div>

      <div data-mobile-extra style="margin-bottom:8px">
        <b>YOUR BEST HAND</b><br>
        <span style="font-size:16px;color:#9ed2a8">
          ${escapeHTML(bestHandDisplay)}
        </span>
      </div>


      <div data-mobile-extra style="margin-bottom:6px">
        <b>Draw:</b> ${escapeHTML(draw.text)}
      </div>
      <div data-mobile-extra style="margin-bottom:6px">
        <b>Board texture:</b> ${escapeHTML(texture.label)} · <span title="Wetness estimates how many straight and flush draws the community cards create. Higher values mean more possible draws and a more dangerous board; it is a heuristic, not a probability.">wetness ${texture.wetness}/5 ⓘ</span>
      </div>

      ${sharedPair ? `
        <div style="background:#34302a;padding:7px;border-radius:6px;margin:7px 0">
          <b style="color:#e7bd79">SHARED BOARD PAIR</b><br>
          Everyone has at least a pair of ${NAMES[sharedPair.rank]}s.
          Your private cards contribute kickers, not the pair.
        </div>
      ` : ''}

      <div data-mobile-extra data-mobile-bottom-info style="font-size:10px;color:#9eacba;border-top:1px solid #46515e;padding-top:6px;margin-top:7px">
        <div>Opponent database: ${escapeHTML(opponentDatabaseSummary())}</div>
        <div style="margin-top:3px">${escapeHTML(street)} · ${active} active opponents · ${folded} folded</div>
        <div style="margin-top:3px"><b>Cards:</b> ${escapeHTML(hole.join(' · ') || 'Not detected')} · <b>Board:</b> ${escapeHTML(board.join(' · ') || 'Not dealt')}</div>
        <div style="margin-top:3px"><b>Available:</b> ${escapeHTML(actions.available.join(' · ') || 'Not detected')}</div>
      </div>

      <details data-mobile-extra id="razers-poker-settings" style="margin-top:10px" ${settingsOpen ? 'open' : ''}>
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
        <button type="button" id="razers-poker-update"
          style="flex:1;padding:7px;cursor:pointer;background:#234b35;
          color:#fff;border:1px solid #4f8b68;border-radius:5px;font-weight:bold"
          aria-live="polite">
          ${updateCheckInFlight ? 'Checking…' : (latestWorkerVersion && compareVersions(latestWorkerVersion,VERSION)>0 ? 'Update v'+escapeHTML(latestWorkerVersion) : 'Check Update')}
        </button>
        <button id="razers-poker-copy" style="flex:1;padding:7px;cursor:pointer">
          Copy diagnostics
        </button>
      </div>
      <div style="display:flex;gap:6px;margin-top:6px">
        <button id="razers-poker-export-logs" style="flex:1;padding:7px;cursor:pointer;background:#234b35;color:#fff;border:1px solid #4f8b68;border-radius:5px;font-weight:bold">
          Export hand logs
        </button>
        <span style="flex:1;font-size:10px;color:#aab4c0;align-self:center">${handLogDetails().hands} hands · ${handLogDetails().snapshots} decision snapshots</span>
      </div>
      <div style="margin-top:6px">
        <button id="razers-poker-clear-db" style="width:100%;padding:7px;cursor:pointer;background:#422b2b;color:#fff;border:1px solid #805050;border-radius:5px">
          Clear local opponent data
        </button>
      </div>
      <div style="font-size:10px;color:#9eacba;margin-top:5px">
        Opponent observations stay on this device. Clearing this database does not affect your Torn Public Key.
      </div>
      </div>
      <div style="font-size:10px;color:#9eacba;margin-top:5px">
        The Public Key only verifies membership when downloading an update. It does not affect poker advice.
      </div> 
      </details>

      <button data-mobile-extra id="razers-poker-details"
        style="width:100%;padding:7px;margin-top:5px;cursor:pointer;
        background:#303d4a;color:#fff;border:1px solid #56616f;border-radius:5px">
        ${detailsOpen ? 'Hide table details ▼' : 'Show table details ▶'}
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

    `;

    const mobileToggle = panel.querySelector('[data-mobile-toggle]');
    if (mobileToggle) {
      const expanded = panel.dataset.mobileExpanded === '1';
      mobileToggle.textContent = expanded ? 'Less' : 'More';
      mobileToggle.setAttribute('aria-expanded',String(expanded));
      mobileToggle.addEventListener('click',event => {
        event.preventDefault(); event.stopPropagation();
        const next = panel.dataset.mobileExpanded !== '1';
        panel.dataset.mobileExpanded = next ? '1' : '0';
        mobileToggle.textContent = next ? 'Less' : 'More';
        mobileToggle.setAttribute('aria-expanded',String(next));
      });
    }

    panel.querySelector('#razers-poker-calc-equity')
      ?.addEventListener('click',() => {
        if(state.turn.status!=='YOUR TURN'||equityPendingKey===signature||equityCacheKey===signature)return;
        equityPendingKey=signature;
        const button=panel.querySelector('#razers-poker-calc-equity');
        if(button){button.disabled=true;button.textContent='Calculating…';}
        const jobToken=++equityJobToken;
        estimateEquity(state,()=>jobToken!==equityJobToken).then(result=>{
          if(jobToken!==equityJobToken)return;
          equityCacheKey=signature;equityCacheValue=result;equityPendingKey='';render(true);
        }).catch(error=>{
          if(jobToken!==equityJobToken)return;
          equityCacheKey=signature;equityCacheValue=null;equityPendingKey='';
          console.warn('[Beaver Poker] Equity calculation failed:',error);render(true);
        });
      });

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

    panel.querySelector('#razers-poker-export-logs')
      ?.addEventListener('click',() => {
        try { const details=exportHandLogs();updateStatus='Exported '+details.hands+' hands and '+details.snapshots+' decision snapshots.'; }
        catch(error) { updateStatus='Hand log export failed: '+String(error?.message||error); }
        lastSignature='';render();
      });

    panel.querySelector('#razers-poker-clear-db')
      ?.addEventListener('click',() => {
        if (!window.confirm('Clear all locally stored Beaver Poker opponent observations on this device? This cannot be undone.')) return;
        saveOpponentDatabase({schema:2,players:{},eventIds:[],stats:{parsedEvents:0,lastScanAt:null,lastGameId:null}});
        lastSignature = '';
        render();
      });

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
          draw,
          opponentDatabase:opponentDatabaseDetails()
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
    },200);
  }

  function start() {
    render();

    const bodyObserver = new MutationObserver(scheduleRender);
    bodyObserver.observe(document.body,{
      childList:true,
      subtree:false
    });

    // Table/root mutations drive refreshes. Avoid a permanent polling loop.

    console.log('[Beaver Poker] v'+VERSION+' initialized');
    checkWorkerScriptUpdate(false);
  }

  // Test-only exports: inactive in normal browser use and never touch Torn controls.
  if (window.__BEAVER_POKER_TEST_MODE__) {
    window.__BEAVER_POKER_TEST_HOOKS__ = {
      money,parseCard,compare,evaluateHand,analyzeDraw,analyzeBoardTexture,
      streetOf,calculatePotOdds,opponentHandWeight,inferOpponentAction,
      parseHistoryActionLine,getRiverAggressionContext,advise,
      classifyObservedAction,observeOpponentHistory,opponentDatabaseDetails,getOpponentTendencies,getAllInOpponents,
      loadOpponentDatabase,recordHandSnapshot,loadHandLogDatabase,handLogDetails,flushHandLogSave,decide
    };
  } else if (document.body) {
    start();
  } else {
    document.addEventListener('DOMContentLoaded',start,{once:true});
  }

})();
