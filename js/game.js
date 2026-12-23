import {
  TILE, COLS, ROWS,
  S_TITLE, S_IDLE, S_UNIT_SEL, S_ACTION_MENU, S_ATK_SELECT,
  S_COMBAT_ANIM, S_ENEMY_TURN, S_WIN, S_LOSE,
  S_TRANS_OUT, S_TRANS_IN, S_VICTORY, S_DRAFT, S_BONUS, FINAL_FLOOR,
  ITEMS, MAX_INVENTORY,
} from './constants.js';
import { GameMap, reachable }    from './map.js';
import { spawnParty, spawnEnemies, DRAFT_POOL, CLASS_INFO, Unit, resetNames, markNamesUsed } from './units.js';
import { resolve, forecast, canCounter, inRange } from './combat.js';
import { strikeLine, fallsLine } from './commentary.js';
import { planEnemyTurn }         from './ai.js';
import { Renderer }              from './renderer.js';
import { SFX, isMuted, toggleMute } from './audio.js';
import { TouchController } from './touch.js';
import { ViewBar } from './viewbar.js';
import { GamepadInput } from './gamepad.js';
import { PadControl } from './padcontrol.js';

/* XP awards — 100 XP per level (XP_PER_LEVEL in units.js) */
const XP_MIN_HIT     = 3;   // floor for a landed hit, so chip damage still counts
const XP_KILL_BASE   = 30;  // + XP_KILL_PER_LV per level of the slain enemy
const XP_KILL_PER_LV = 5;
const XP_BOSS_BONUS  = 50;
const XP_HEAL        = 10;
const XP_STEAL       = 15;

/* Battle pacing (ms). Each automatic action waits after the one before it so
   its log line and battle text can be read before the next thing happens. */
const LEAP_FRAMES  = 60;    // a 3D level-transition leap lasts this many frames (1s)
const ACTION_DELAY = 1000;  // after a strike, and after a kill / loot message
const FINISH_DELAY = 500;   // after the last strike of a player's own attack — control returns right after
const MOVE_DELAY   = 600;   // an enemy walking somewhere: nothing new to read, but you want to see it move

/* unit names inside log / battle text are always coloured by side */
const NAME_PLAYER = '#60e060';
const NAME_ENEMY  = '#ff6060';

/* ═══════════ Tutorial messages ═══════════
   Each fires once, triggered by game events.
   Teaches through play — prompts appear at the moment
   the player needs the information, not before. */
const TUT = {
  start:       'Click a blue unit to select it.',
  selected:    'Blue tiles = move range. Click one to move!',
  moved:       'Choose ATTACK if an enemy is nearby, or WAIT.',
  atk_mode:    'Hover enemies to see the Combat Forecast!',
  first_kill:  'Sword beats Axe! Axe beats Lance! Lance beats Sword!',
  terrain:     'Forests: DEF+1 AVO+15. Stand on them for cover!',
  fort:        'Forts: DEF+2 AVO+20 and heal 10% HP each turn!',
  end_turn:    'All units done? Click END TURN on the right.',
  enemy_go:    'Enemy phase! They follow the same combat rules.',
  ranged:      'Archers: range 2. Mages: range 1-2. Use them wisely!',
  items:       'Each unit has a Potion! Use ITEM to heal in battle.',
  item_drop:   'Enemies drop loot! Move onto it to pick it up.',
  pickup:      'Item picked up! Open ITEM in the action menu to use it.',
  log_intro:   'PLAY LOG records the action. Select an entry to view or rewind history!',
  rewind_how:  'Use \u2191\u2193 arrows to browse history. CONTINUE restores the game — costs 1 \u21BA charge.',
};

class Game {
  constructor() {
    this.cv   = document.getElementById('gameCanvas');
    this.ren  = new Renderer(this.cv);
    this.state = S_TITLE;
    this.phase = 'player';
    this.floor = 0;
    this.turn  = 1;
    this.difficulty = 'easy';  // 'easy', 'medium', 'hard'

    this.map     = null;
    this.players = [];
    this.enemies = [];

    /* selection state */
    this.sel       = null;
    this.moveRange = null;
    this.atkRange  = null;
    this.preview   = null;
    this.cur       = { x: 0, y: 0 };
    this._inspecting = false;

    /* action menu */
    this.menuPos  = null;
    this.menuOpts = [];
    this.menuIdx  = 0;
    this._menuBounds = null;
    this._prevPos = null;

    /* team draft */
    this.roster    = null;   // ['LORD','FIGHTER',...] chosen classes
    this._draftPool = [];    // available picks
    this._draftSel  = 0;    // cursor index
    this._draftPicks = [];   // currently picked classes

    /* post-floor bonus */
    this._bonusOpts = [];    // [{label, desc, action}]
    this._bonusSel  = 0;

    /* enemy turn queue */
    this._eActions = null;
    this._eIdx     = 0;
    this._actionAt = 0;      // performance.now() before which the next automatic action must wait

    /* dropped items on map */
    this.droppedItems = [];  // [{item, x, y}]

    /* play log */
    this.playLog     = [];   // [{text, color, snap}] — capped at 80 entries
    this.snapshots   = [];   // game-state snapshots for rewind
    this.rewindsLeft = 3;    // charges remaining this level
    this._historyView = null; // {snap, entry} when browsing history, null otherwise
    this._latestSnap  = null; // most recent snapshot — attached to log entries
    this._logScroll   = 0;   // 0 = show latest; positive = show older entries
    this._allEnemies = [];   // all enemies spawned this level (incl. dead) for rewind
    this._atkConfirm  = null; // {atk, def, af, df} — confirm overlay before firing combat
    this._hasSave = (() => { try { return !!localStorage.getItem('emblemtactics_save'); } catch (e) { return false; } })();

    /* combat animation */
    this._combatLog = [];
    this._combatIdx = 0;
    this._enemyCombatPending = false;
    this._combatAtk = null;
    this._combatDef = null;
    this._strike = null;     // the strike just landed — {src, tgt, hit, crit, at}, for the 2D animation
    this._healMode = false;
    this._stealMode = false;
    this._itemMenu = null;  // { items: [...], sel: 0 } when open

    /* tutorial */
    this.tut = null;

    /* level transition animation */
    this.trans = null;   // { walkers, path, step, total, dir }

    this.cv.addEventListener('click',       e => this._click(e));
    this.cv.addEventListener('contextmenu', e => { e.preventDefault(); this._cancel(); });
    this.cv.addEventListener('mousemove',   e => this._hover(e));
    this.cv.addEventListener('mousedown',   e => this._mouseDown(e));
    window.addEventListener('mouseup',      () => this._mouseUp());
    this._drag3d = null;         // an in-progress drag on the 3D board
    this._suppressClick = false; // swallow the click that ends a drag
    this.cv.addEventListener('wheel',       e => this._onWheel(e), { passive: false });
    document.addEventListener('keydown',    e => this._keyDown(e));

    /* mobile touch support — pinch-zoom, pan, tap-to-play */
    this.touch = new TouchController(this.cv, this);
    /* the 2D | 3D switch and camera buttons above the playfield */
    this.ren.bar = new ViewBar(document.getElementById('viewbar'), {
      onMode: on3d => { this.ren.setMode3d(on3d); SFX.select(); },
      onTool: name => this._viewTool(name),
    });
    /* the bar spans only the map (in landscape the info panel sits to its right) */
    this.touch.onFit = (panX, zoom, vw) => {
      const left = Math.max(0, panX);
      this.ren.bar.place(left, Math.min(COLS * TILE * zoom, vw - left));
    };
    this.touch.refit();
    /* re-fit the view whenever the renderer resizes the canvas (orientation
       change flipping the info pane between beside/below the map) */
    this.ren.onResize = () => this.touch.refit();
    /* controller support (see gamepad.js and padcontrol.js) */
    this.padMode = false;     // true while the controller, not the mouse, is being used
    this.padNotice = null;    // {text, until}: a connect / layout message to show for a few seconds
    this.padCtl = new PadControl(this);
    this.pad = new GamepadInput(
      action => this.padCtl.action(action),
      text => { this.padNotice = { text, until: performance.now() + 5000 }; });
    this._loop();
  }

  /* ═══════════ PLAY LOG & REWIND ═══════════ */

  /* Split log text into runs [{t, c?}] — unit names get a side colour
     (green player / red enemy), everything else has no `c` and takes the
     entry's own colour when drawn. */
  _nameRuns(text) {
    const side = new Map();
    for (const u of [...this.players, ...this.enemies, ...this._allEnemies]) side.set(u.name, u.isPlayer);
    if (!side.size) return [{ t: text }];
    const pattern = [...side.keys()]
      .sort((a, b) => b.length - a.length)
      .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|');
    const re = new RegExp(pattern, 'g');
    const runs = [];
    let last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) runs.push({ t: text.slice(last, m.index) });
      runs.push({ t: m[0], c: side.get(m[0]) ? NAME_PLAYER : NAME_ENEMY });
      last = m.index + m[0].length;
    }
    if (last < text.length) runs.push({ t: text.slice(last) });
    return runs;
  }

  _addLog(text, color = '#a0a0c0') {
    const runs = this._nameRuns(text);
    /* capture the exact playfield state before this entry is added so
       history view can show precisely what the board looked like at this moment */
    this.playLog.push({ text, runs, color, snap: this._captureState() });
    if (this.playLog.length > 120) this.playLog.shift();
  }

  /* Give a player unit XP; a level-up fully restores its HP (see Unit.levelUp). */
  _awardXp(u, amount) {
    if (!u || !u.isPlayer || !u.alive || amount <= 0) return;
    const gained = u.gainXp(amount);
    if (gained > 0) {
      SFX.levelUp();
      this._addLog(`${u.name} reached Lv.${u.level}! HP restored`, '#ffd700');
    }
  }

  /* Shallow-copy of the current playfield — used both by _addLog (per-entry)
     and by _takeSnapshot (major checkpoints stored in snapshots[]). */
  _captureState() {
    const snapUnit = u => ({
      unit: u,
      x: u.x, y: u.y, hp: u.hp, alive: u.alive,
      moved: u.moved, acted: u.acted,
      str: u.str, spd: u.spd, def: u.def,
      mag: u.mag, skl: u.skl, lck: u.lck, res: u.res,
      maxHp: u.maxHp, level: u.level, xp: u.xp,
      inventory: u.inventory.map(i => ({ ...i })),
    });
    return {
      turn: this.turn,
      logLen: this.playLog.length,   // entries before this snap
      playerStates: this.players.map(snapUnit),
      enemyStates:  this._allEnemies.map(snapUnit),
      droppedItems: this.droppedItems.map(d => ({ item: { ...d.item }, x: d.x, y: d.y })),
    };
  }

  _takeSnapshot() {
    const snap = this._captureState();
    this.snapshots.push(snap);
    if (this.snapshots.length > 12) this.snapshots.shift();
    this._latestSnap = this.snapshots[this.snapshots.length - 1];
  }

  _restoreSnapshot(snap) {
    const restoreUnit = (s) => {
      const u = s.unit;
      u.x = s.x; u.y = s.y; u.hp = s.hp; u.alive = s.alive;
      u.moved = s.moved; u.acted = s.acted;
      u.str = s.str; u.spd = s.spd; u.def = s.def;
      u.mag = s.mag; u.skl = s.skl; u.lck = s.lck; u.res = s.res;
      u.maxHp = s.maxHp; u.level = s.level; u.xp = s.xp;
      u.inventory = s.inventory.map(i => ({ ...i }));
    };
    snap.playerStates.forEach(restoreUnit);
    snap.enemyStates.forEach(restoreUnit);
    this.players = snap.playerStates.filter(s => s.alive).map(s => s.unit);
    this.enemies = snap.enemyStates.filter(s => s.alive).map(s => s.unit);
    this.droppedItems = snap.droppedItems.map(d => ({ item: { ...d.item }, x: d.x, y: d.y }));
    this.turn = snap.turn;
    this.playLog = this.playLog.slice(0, snap.logLen);

    /* trim major snapshots that came after this restore point */
    this.snapshots = this.snapshots.filter(s => s.logLen <= snap.logLen);

    /* reset any in-flight state */
    this.phase = 'player';
    this.state = S_IDLE;
    this._eActions = null; this._eIdx = 0; this._actionAt = 0;
    this._enemyCombatPending = false;
    this._combatLog = []; this._combatIdx = 0;
    this._historyView = null;
    this._logScroll   = 0;
    this._latestSnap = this.snapshots.length ? this.snapshots[this.snapshots.length - 1] : null;
    this._deselect();

    this.rewindsLeft--;
    this._addLog(`↺ Rewound to Turn ${snap.turn}`, '#40d0f0');
    SFX.menuSelect();
  }

  /* ═══════════ TUTORIAL ═══════════ */
  _tutInit() {
    this.tut = { shown: new Set(), msg: '', timer: 0 };
  }
  _tutShow(key) {
    if (!this.tut || this.tut.shown.has(key)) return;
    this.tut.shown.add(key);
    this.tut.msg = TUT[key] || '';
    this.tut.timer = 300; // ~5 sec at 60fps
  }
  _tutTick() {
    if (this.tut && this.tut.timer > 0) this.tut.timer--;
  }

  /* ═══════════ LOOP ═══════════ */
  _loop() {
    this.pad.poll(performance.now());
    this.padCtl.update();
    this.ren.tick();
    this._update();
    this.ren.draw(this);
    requestAnimationFrame(() => this._loop());
  }

  _update() {
    this._tutTick();
    if (this.state === S_TRANS_OUT || this.state === S_TRANS_IN) { this._stepTransition(); return; }
    if (this.state === S_ENEMY_TURN) this._stepEnemy();
    else if (this.state === S_COMBAT_ANIM) this._stepCombatAnim();

    /* tutorial: detect when all player units are done */
    if (this.tut && this.state === S_IDLE && this.phase === 'player') {
      if (this.players.every(p => p.done)) this._tutShow('end_turn');
    }
  }

  /* ═══════════ LEVEL SETUP ═══════════ */

  /* true only before the first action of a level — hides the button as soon as play starts */
  get _canRegen() {
    return this.turn === 1 && this.phase === 'player' && this.state === S_IDLE &&
           !this._historyView && !this.players.some(p => p.moved || p.acted);
  }

  _startLevel() {
    this.map = new GameMap(this.floor);

    const existing = this.players.length > 0 ? this.players.filter(p => p.alive) : null;
    this.players = spawnParty(this.map.playerSpawns, this.floor, existing, this.difficulty, this.roster);
    this.enemies = spawnEnemies(this.map.enemySpawns, this.floor, this.difficulty);
    this._allEnemies = this.enemies.slice(); // keep refs to all enemies for rewind

    this.droppedItems = [];
    this.state = S_IDLE;
    this.phase = 'player';
    this.turn  = 1;
    this._deselect();
    if (this.map.playerSpawns[0]) this.cur = { ...this.map.playerSpawns[0] };

    /* reset log and rewind state for new level */
    this.playLog      = [];
    this.snapshots    = [];
    this.rewindsLeft  = 3;
    this._historyView = null;
    this._atkConfirm  = null;
    this._latestSnap  = null;
    this._logScroll   = 0;
    this._takeSnapshot(); // Turn 1 initial state — sets _latestSnap before first log entry
    const levelLabel = this.floor === 0 ? 'Tutorial' : `Level ${this.floor}`;
    this._addLog(`── ${levelLabel} begins ──`, '#ffd700');

    /* start tutorial on floor 1 */
    if (this.floor === 0) {
      this._tutInit();
      this._tutShow('start');
    } else {
      this.tut = null;
    }

    /* auto-save at the start of each non-tutorial level */
    if (this.floor >= 1) this._saveGame();
  }

  /* ═══════════ INPUT ═══════════ */
  _px(e) {
    const r = this.cv.getBoundingClientRect();
    return { px: (e.clientX - r.left) * (this.cv.width  / r.width),
             py: (e.clientY - r.top)  * (this.cv.height / r.height) };
  }

  /* the map tile under a canvas pixel ({x:-1,y:-1} when none). In the 3D view
     the board is projected, so the renderer's picking is asked instead. */
  _tileAt(px, py) {
    const v3 = this.ren._v3;
    if (v3) {
      const t = v3.pick(px, py);
      return t ? { cx: t.x, cy: t.y } : { cx: -1, cy: -1 };
    }
    return { cx: Math.floor(px / TILE), cy: Math.floor(py / TILE) };
  }

  /* a camera button on the view bar */
  _viewTool(name) {
    const v3 = this.ren._v3;
    if (!v3) return;
    if      (name === 'rotLeft')  v3.rotate(-1);
    else if (name === 'rotRight') v3.rotate(1);
    else if (name === 'tiltUp')   v3.tilt(1);
    else if (name === 'tiltDown') v3.tilt(-1);
    else if (name === 'zoomIn')   v3.zoomBy(1.25);
    else if (name === 'zoomOut')  v3.zoomBy(1 / 1.25);
    else if (name === 'reset')    v3.reset();
    SFX.select();
  }

  /* ── 3D camera by mouse: a drag that starts on the board pans it; one that starts in the
     space around it rotates and tilts the view. Shift- or middle-drag always pans. ── */
  _mouseDown(e) {
    const v3 = this.ren._v3;
    if (!v3 || (e.button !== 0 && e.button !== 1)) return;
    const { px, py } = this._px(e);
    if (px < 0 || py < 0 || px >= COLS * TILE || py >= ROWS * TILE) return;
    if (e.button === 1) e.preventDefault();
    this._drag3d = { px, py, cx: e.clientX, cy: e.clientY, moved: false,
                     pan: e.button === 1 || e.shiftKey || !!v3.pick(px, py) };
  }

  _dragMove(e) {
    const d = this._drag3d, v3 = this.ren._v3;
    if (!v3) { this._drag3d = null; return; }
    if (!d.moved && Math.hypot(e.clientX - d.cx, e.clientY - d.cy) < 6) return;   // still a click
    d.moved = true;
    const { px, py } = this._px(e);
    if (d.pan) v3.pan(px - d.px, py - d.py); else v3.drag(px - d.px, py - d.py);
    d.px = px; d.py = py;
    this.cv.style.cursor = d.pan ? 'move' : 'grabbing';
  }

  _mouseUp() {
    const d = this._drag3d;
    if (!d) return;
    this._drag3d = null;
    this.cv.style.cursor = '';
    if (d.moved) {                       // the click that follows a drag is not a click
      this._suppressClick = true;
      setTimeout(() => { this._suppressClick = false; }, 0);
    }
  }

  _hover(e) {
    this.padMode = false;                    // the mouse (or a touch) has taken over from the controller
    if (this._drag3d) { this._dragMove(e); return; }
    const { px, py } = this._px(e);
    const { cx, cy } = this._tileAt(px, py);
    if (cx >= 0 && cx < COLS && cy >= 0 && cy < ROWS) this._setCursor(cx, cy);
  }

  /* put the board cursor on a tile — mouse hover and the controller both come through here */
  _setCursor(cx, cy) {
    this.cur = { x: cx, y: cy };
    if (this.state === S_ATK_SELECT && this.sel) this._updatePreview(cx, cy);

    /* tutorial: terrain tips when on relevant tiles */
    if (this.tut) {
      const t = this.map.at(cx, cy);
      if (t.def > 0 && t.heal)  this._tutShow('fort');
      else if (t.def > 0)       this._tutShow('terrain');
    }
  }

  _click(e) {
    if (this._suppressClick) return;
    this.padMode = false;
    const { px, py } = this._px(e);
    this._clickAt(px, py);
  }

  /* A click at canvas pixel (px, py). `tile` ({cx, cy}) names the board tile outright — the controller
     passes it, since it has no pixel on the board to pick from. */
  _clickAt(px, py, tile = null) {
    const { cx, cy } = tile || this._tileAt(px, py);

    /* sound toggle — always available */
    const sb = this.ren.soundBtn;
    if (sb && px >= sb.x && px <= sb.x + sb.w && py >= sb.y && py <= sb.y + sb.h) { toggleMute(); return; }


    /* ── history view intercepts all clicks ── */
    if (this._historyView) {
      /* OLDER / NEWER nav buttons in the map banner */
      const ob = this.ren._histNavOlder;
      const nb = this.ren._histNavNewer;
      if (ob && px >= ob.x && px <= ob.x + ob.w && py >= ob.y && py <= ob.y + ob.h) {
        this._historyNavigate(-1); return;
      }
      if (nb && px >= nb.x && px <= nb.x + nb.w && py >= nb.y && py <= nb.y + nb.h) {
        this._historyNavigate(1); return;
      }
      /* CONTINUE button — restore snapshot, costs a charge */
      const cb = this.ren._histContinueBtn;
      if (cb && px >= cb.x && px <= cb.x + cb.w && py >= cb.y && py <= cb.y + cb.h) {
        if (this.rewindsLeft > 0) {
          this._restoreSnapshot(this._historyView.snap);
        }
        return;
      }
      /* CANCEL button — free */
      const xb = this.ren._histCancelBtn;
      if (xb && px >= xb.x && px <= xb.x + xb.w && py >= xb.y && py <= xb.y + xb.h) {
        this._historyView = null;
        SFX.menuBack();
        return;
      }
      /* clicking a different log entry changes the preview (still free) */
      const leb = this.ren._logEntryBounds;
      if (leb) {
        for (const b of leb) {
          if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h && b.entry && b.entry.snap) {
            this._historyView = { snap: b.entry.snap, entry: b.entry };
            SFX.select();
            return;
          }
        }
      }
      /* click outside log/buttons — cancel history view */
      this._historyView = null;
      SFX.menuBack();
      return;
    }
    /* ── attack confirm overlay intercepts all clicks ── */
    if (this._atkConfirm) {
      const ab = this.ren._atkConfirmAttackBtn;
      const xb = this.ren._atkConfirmCancelBtn;
      if (ab && px >= ab.x && px <= ab.x + ab.w && py >= ab.y && py <= ab.y + ab.h) {
        const { atk, def } = this._atkConfirm;
        this._atkConfirm = null;
        this._doCombat(atk, def);
        return;
      }
      if (xb && px >= xb.x && px <= xb.x + xb.w && py >= xb.y && py <= xb.y + xb.h) {
        this._atkConfirm = null;
        SFX.menuBack();
        return;
      }
      return; // consume all other clicks while confirm is open
    }

    /* ── log scroll arrow clicks ── */
    const scrollUp = this.ren._logScrollUp;
    const scrollDn = this.ren._logScrollDown;
    if (scrollUp && px >= scrollUp.x && px <= scrollUp.x + scrollUp.w && py >= scrollUp.y && py <= scrollUp.y + scrollUp.h) {
      const maxScroll = Math.max(0, (this.playLog ? this.playLog.length : 0) - 7);
      this._logScroll = Math.min(this._logScroll + 1, maxScroll);
      return;
    }
    if (scrollDn && px >= scrollDn.x && px <= scrollDn.x + scrollDn.w && py >= scrollDn.y && py <= scrollDn.y + scrollDn.h) {
      this._logScroll = Math.max(0, this._logScroll - 1);
      return;
    }

    /* ── log entry click — enter history view (free) ── */
    const leb = this.ren._logEntryBounds;
    if (leb && (this.state === S_IDLE || this.state === S_LOSE || this.state === S_WIN)) {
      for (const b of leb) {
        if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h && b.entry && b.entry.snap) {
          this._historyView = { snap: b.entry.snap, entry: b.entry };
          this._tutShow('rewind_how');
          SFX.select();
          return;
        }
      }
    }

    if (this.state === S_TITLE) {
      const btns = this.ren._titleBtns;
      if (btns) {
        const hit = (b) => b && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h;
        if (hit(btns.tutorial)) {
          SFX.titleMelody(); resetNames(); this.difficulty = 'easy'; this.floor = 0;
          this.roster = ['LORD','FIGHTER','MAGE','ARCHER']; this._startLevel(); return;
        }
        if (hit(btns.easy)) {
          SFX.titleMelody(); resetNames(); this.difficulty = 'easy'; this.floor = 1; this._beginDraft(); return;
        }
        if (hit(btns.medium)) {
          SFX.titleMelody(); resetNames(); this.difficulty = 'medium'; this.floor = 1; this._beginDraft(); return;
        }
        if (hit(btns.hard)) {
          SFX.titleMelody(); resetNames(); this.difficulty = 'hard'; this.floor = 1; this._beginDraft(); return;
        }
        if (hit(btns.cont)) {
          SFX.titleMelody(); this._loadGame(); return;
        }
      }
      return;
    }
    if (this.state === S_WIN) {
      if (this.floor >= FINAL_FLOOR) { this.state = S_VICTORY; SFX.victoryMelody(); return; }
      this._beginBonus(); return;
    }
    if (this.state === S_BONUS) { this._clickBonus(px, py); return; }
    if (this.state === S_DRAFT) { this._clickDraft(px, py); return; }
    if (this.state === S_VICTORY) { this._clickVictory(px, py); return; }
    if (this.state === S_LOSE) {
      /* any tap/click outside a log entry restarts — log-entry clicks are handled
         earlier in this handler so rewind is still accessible before this line */
      this.floor = 0; this.players = []; this.roster = null; this.state = S_TITLE;
      return;
    }
    if (this.state === S_ENEMY_TURN || this.state === S_COMBAT_ANIM ||
        this.state === S_TRANS_OUT || this.state === S_TRANS_IN) return;

    /* action menu — clicking outside the menu cancels (undo move) */
    if (this.state === S_ACTION_MENU) {
      const b = this._menuBounds;
      if (b && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) {
        this._clickMenu(px, py);
      } else {
        this._cancel();
      }
      return;
    }

    /* attack select — clicking outside the map cancels back to menu */
    if (this.state === S_ATK_SELECT) {
      if (cx < 0 || cx >= COLS || cy < 0 || cy >= ROWS) { this._cancel(); return; }
      this._clickAtkSelect(cx, cy);
      return;
    }

    /* sidebar buttons (only in idle / unit-select, not during action menu or atk select) */
    if (this.phase === 'player') {
      const b = this.ren.endTurnBtn;
      if (b && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) { this._endPlayerTurn(); return; }
      const rb = this.ren._regenBtn;
      if (rb && px >= rb.x && px <= rb.x + rb.w && py >= rb.y && py <= rb.y + rb.h && this._canRegen) {
        SFX.menuSelect();
        this._startLevel();
        return;
      }
    }

    if (cx < 0 || cx >= COLS || cy < 0 || cy >= ROWS) return;

    switch (this.state) {
      case S_IDLE:        this._clickIdle(cx, cy);      break;
      case S_UNIT_SEL:    this._clickSelected(cx, cy);   break;
    }
  }

  /* ── idle ── */
  _clickIdle(cx, cy) {
    /* clicking a friendly unit selects it */
    const u = this._playerAt(cx, cy);
    if (u && !u.done) { SFX.select(); this._select(u); return; }
    /* clicking an enemy shows its threat range */
    const e = this._enemyAt(cx, cy);
    if (e) { SFX.select(); this._inspectEnemy(e); return; }
    /* clicking empty clears any inspection */
    if (this._inspecting) this._deselect();
  }

  /* ── unit selected ── */
  _clickSelected(cx, cy) {
    const other = this._playerAt(cx, cy);
    if (other && other !== this.sel && !other.done) { SFX.select(); this._select(other); return; }

    if (!this.moveRange || !this.moveRange.some(t => t.x === cx && t.y === cy)) {
      this._deselect(); return;
    }
    if (this._enemyAt(cx, cy)) return;

    this._prevPos = { x: this.sel.x, y: this.sel.y };
    this.sel.x = cx; this.sel.y = cy; this.sel.moved = true;
    SFX.move();
    /* auto-pickup dropped items */
    this._pickupItems(this.sel);
    this._showActionMenu();
    this._tutShow('moved');
  }

  /* ── action menu ── */
  _clickMenu(px, py) {
    const b = this._menuBounds;
    if (!b || px < b.x || px > b.x + b.w || py < b.y || py > b.y + b.h) return;

    /* menu rows are laid out in the renderer's local (unscaled) units,
       then stretched by the sidebar's current font/spacing scale — undo
       that scale, using the row geometry the renderer actually drew with
       (it varies: portrait's action menu is much bigger, see _menu()) */
    const scale = this.ren._sideRect.scale;
    const { rowOffset, itemH } = this.ren._menuGeom || { rowOffset: 20, itemH: 40 };
    const idx = Math.floor((py - b.y - rowOffset * scale) / (itemH * scale));
    this._chooseMenu(idx);
  }

  /* pick action-menu row `idx` (a click on it, or A on the controller) */
  _chooseMenu(idx) {
    if (idx < 0 || idx >= this.menuOpts.length) return;
    const opt = this.menuOpts[idx];
    if (!opt.on) return;

    if (opt.action === 'attack') {
      SFX.menuSelect();
      this.state = S_ATK_SELECT;
      this._healMode = false;
      this._stealMode = false;
      this.atkRange = this._atkTiles(this.sel);
      this.moveRange = null;
      this.preview = null;
      this._tutShow('atk_mode');
    } else if (opt.action === 'heal') {
      SFX.menuSelect();
      this.state = S_ATK_SELECT;
      this._healMode = true;
      this.atkRange = this._atkTiles(this.sel);
      this.moveRange = null;
      this.preview = null;
    } else if (opt.action === 'steal') {
      SFX.menuSelect();
      this.state = S_ATK_SELECT;
      this._stealMode = true;
      this._healMode = false;
      this.atkRange = this._atkTiles(this.sel);
      this.moveRange = null;
      this.preview = null;
    } else if (opt.action === 'item') {
      SFX.menuSelect();
      this._openItemMenu();
    } else if (opt.action === 'use_item') {
      SFX.menuSelect();
      const im = this._itemMenu;
      if (im && im.items[opt.idx]) {
        this._useItem(im.items[opt.idx], im.unit);
        im.unit.acted = true;
        this._itemMenu = null;
        this._deselect();
        this._checkEnd();
      }
    } else if (opt.action === 'item_back') {
      SFX.menuBack();
      this._itemMenu = null;
      this._showActionMenu();
    } else if (opt.action === 'wait') {
      SFX.menuSelect();
      this.sel.acted = true;
      this._deselect();
      this._checkEnd();
    } else if (opt.action === 'back') {
      SFX.menuBack();
      this.sel.x = this._prevPos.x;
      this.sel.y = this._prevPos.y;
      this.sel.moved = false;
      this._select(this.sel);
    }
  }

  /* ── attack / heal / steal target ── */
  _clickAtkSelect(cx, cy) {
    if (this._healMode) {
      const tgt = this._playerAt(cx, cy);
      if (!tgt || tgt === this.sel || tgt.hp >= tgt.maxHp || !inRange(this.sel, cx, cy)) {
        this._showActionMenu(); return;
      }
      const healAmt = this.sel.mag + this.sel.weapon.mt + 10;
      const actual = Math.min(tgt.maxHp - tgt.hp, healAmt);
      tgt.hp = Math.min(tgt.maxHp, tgt.hp + healAmt);
      this._addLog(`${this.sel.name} heals ${tgt.name}: +${actual} HP`, '#80ff80');
      SFX.hit();
      if (actual > 0) this._awardXp(this.sel, XP_HEAL);
      this.sel.acted = true;
      this._healMode = false;
      this._deselect();
      this._checkEnd();
      return;
    }
    if (this._stealMode) {
      const tgt = this._enemyAt(cx, cy);
      if (!tgt || !inRange(this.sel, cx, cy) || tgt.inventory.length === 0) {
        this._showActionMenu(); return;
      }
      /* steal: SPD check — succeed if thief faster, else 50% + (spd diff * 5)% */
      const spdDiff = this.sel.spd - tgt.spd;
      const chance = Math.min(100, Math.max(20, 50 + spdDiff * 5));
      if (Math.random() * 100 < chance && this.sel.inventory.length < MAX_INVENTORY) {
        const stolen = tgt.inventory.splice(0, 1)[0];
        this.sel.inventory.push(stolen);
        this._addLog(`${this.sel.name} steals ${stolen.name}!`, '#c0ff80');
        SFX.hit();
        this._awardXp(this.sel, XP_STEAL);
      } else {
        this._addLog(`${this.sel.name}: steal failed!`, '#a0a060');
        SFX.miss();
      }
      this.sel.acted = true;
      this._stealMode = false;
      this._deselect();
      this._checkEnd();
      return;
    }
    const tgt = this._enemyAt(cx, cy);
    if (!tgt || !inRange(this.sel, cx, cy)) {
      this._showActionMenu();
      return;
    }
    /* show confirmation overlay before committing to combat */
    const dt = this.map.at(tgt.x, tgt.y);
    const at = this.map.at(this.sel.x, this.sel.y);
    const af = forecast(this.sel, tgt, dt);
    const df = canCounter(this.sel, tgt) ? forecast(tgt, this.sel, at) : null;
    this._atkConfirm = { atk: this.sel, def: tgt, af, df };
    SFX.menuOpen();
  }

  /* ── keyboard ── */
  _keyDown(e) {
    if (e.key === 'Escape') { this._cancel(); return; }

    /* view: V flips between the flat map and the 3D isometric view; in 3D, Q / E rotate, + / - zoom, R resets */
    if (!e.ctrlKey && !e.metaKey && !e.altKey && this.state !== S_TITLE) {
      const k = e.key.toLowerCase();
      if (k === 'v') { this.ren.setMode3d(!this.ren.mode3d); return; }
      const v3 = this.ren._v3;
      if (v3) {
        if (k === 'q') { v3.rotate(-1); return; }
        if (k === 'e') { v3.rotate(1); return; }
        if (k === '+' || k === '=') { v3.zoomBy(1.25); return; }
        if (k === '-' || k === '_') { v3.zoomBy(1 / 1.25); return; }
        if (k === 'r') { v3.reset(); return; }
      }
    }

    /* arrow keys navigate history entries when the log is in history view */
    if (this._historyView && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      this._historyNavigate(e.key === 'ArrowUp' ? -1 : 1);
      return;
    }

    /* Enter / Space confirm rewind while browsing history */
    if (this._historyView && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      if (this.rewindsLeft > 0) this._restoreSnapshot(this._historyView.snap);
      return;
    }
  }

  /* Move through log entries that carry a snapshot.
     dir: -1 = older (ArrowUp), +1 = newer (ArrowDown).
     Auto-scrolls the panel so the newly selected entry stays in view. */
  _historyNavigate(dir) {
    const LOG_LINES = 7;
    const log = this.playLog || [];
    const curEntry = this._historyView.entry;
    const curIdx   = log.indexOf(curEntry);

    /* search for next snapped entry in the given direction */
    let newIdx = -1;
    if (dir === -1) {
      /* older — walk toward index 0 */
      const from = curIdx < 0 ? log.length - 1 : curIdx - 1;
      for (let i = from; i >= 0; i--) {
        if (log[i].snap) { newIdx = i; break; }
      }
    } else {
      /* newer — walk toward end */
      const from = curIdx < 0 ? 0 : curIdx + 1;
      for (let i = from; i < log.length; i++) {
        if (log[i].snap) { newIdx = i; break; }
      }
    }
    if (newIdx < 0) return; // already at the boundary

    const newEntry = log[newIdx];
    this._historyView = { snap: newEntry.snap, entry: newEntry };
    this._tutShow('rewind_how');
    SFX.select();

    /* auto-scroll so the selected entry stays inside the visible window */
    const total    = log.length;
    const scroll   = Math.max(0, this._logScroll || 0);
    const endIdx   = total - scroll;
    const startIdx = Math.max(0, endIdx - LOG_LINES);

    if (newIdx < startIdx) {
      /* entry is above the visible window — scroll up (show older) */
      this._logScroll = Math.max(0, total - newIdx - LOG_LINES);
    } else if (newIdx >= endIdx) {
      /* entry is below the visible window — scroll down (show newer) */
      this._logScroll = Math.max(0, total - newIdx - 1);
    }
  }

  /* ── cancel (right-click / Escape) ── */
  _cancel() {
    if (this._atkConfirm)  { this._atkConfirm  = null; SFX.menuBack(); return; }
    if (this._historyView) { this._historyView = null; SFX.menuBack(); return; }
    if (this.state === S_ENEMY_TURN || this.state === S_COMBAT_ANIM ||
        this.state === S_WIN || this.state === S_LOSE || this.state === S_TITLE ||
        this.state === S_TRANS_OUT || this.state === S_TRANS_IN ||
        this.state === S_VICTORY) return;

    SFX.menuBack();
    if (this.state === S_ATK_SELECT) {
      /* back to action menu */
      this._showActionMenu();
    } else if (this.state === S_ACTION_MENU) {
      /* undo move, back to unit selected */
      if (this.sel && this._prevPos) {
        this.sel.x = this._prevPos.x;
        this.sel.y = this._prevPos.y;
        this.sel.moved = false;
        this._select(this.sel);
      } else {
        this._deselect();
      }
    } else if (this.state === S_UNIT_SEL) {
      /* deselect unit */
      this._deselect();
    }
  }

  /* ── mouse wheel — scroll the play log ── */
  _onWheel(e) {
    const { px, py } = this._px(e);
    /* over the 3D board the wheel zooms the camera */
    const v3 = this.ren._v3;
    if (v3 && px >= 0 && py >= 0 && px < COLS * TILE && py < ROWS * TILE) {
      e.preventDefault();
      v3.zoomAt(e.deltaY > 0 ? 1 / 1.15 : 1.15, px, py);
      return;
    }
    /* check if wheel is over the log panel area */
    const logPanel = this.ren._logPanelBounds;
    if (!logPanel) return;
    if (px < logPanel.x || px > logPanel.x + logPanel.w) return;
    if (py < logPanel.y || py > logPanel.y + logPanel.h) return;
    e.preventDefault();
    const dir = e.deltaY > 0 ? -1 : 1; // scroll up = show older
    const maxScroll = Math.max(0, (this.playLog ? this.playLog.length : 0) - 7);
    this._logScroll = Math.max(0, Math.min(this._logScroll + dir, maxScroll));
  }

  /* ═══════════ COMBAT ═══════════ */
  _doCombat(atk, def) {
    const at = this.map.at(atk.x, atk.y);
    const dt = this.map.at(def.x, def.y);
    this._combatLog = resolve(atk, def, at, dt);
    this._combatIdx = 0;
    this._combatAtk = atk;   // track attacker for visual feedback
    this._combatDef = def;   // track defender for visual feedback
    this.sel = atk;           // selection ring on attacker
    this.state = S_COMBAT_ANIM;
    /* show combat forecast in sidebar during enemy combat */
    const af = forecast(atk, def, dt);
    const df = canCounter(atk, def) ? forecast(def, atk, at) : null;
    this.preview = { atk, def, af, df };
  }

  _stepCombatAnim() {
    const now = performance.now();
    if (now < this._actionAt) return;   // pause so the last log line can be read

    /* one strike per step: apply damage + play sound + log it, then wait */
    if (this._combatIdx < this._combatLog.length) {
      const entry = this._combatLog[this._combatIdx++];
      if (entry.dmg > 0) entry.tgt.takeDmg(entry.dmg);
      const said = strikeLine(entry, this._combatLog.slice(0, this._combatIdx - 1), this._combatAtk);
      const col = entry.src.isPlayer ? (entry.crit ? '#c0c0ff' : '#8080ff')
                                      : (entry.crit ? '#ffc0c0' : '#ff8080');
      if (!entry.hit) SFX.miss(); else if (entry.crit) SFX.crit(); else SFX.hit();
      this._strike = { src: entry.src, tgt: entry.tgt, hit: entry.hit, crit: entry.crit, at: now };   // drives the 2D strike animation
      this._addLog(said, col);
      /* XP for the player's strikes — damage dealt, plus a bonus for the kill */
      if (entry.src.isPlayer && entry.hit && !entry.tgt.isPlayer) {
        let xp = Math.max(XP_MIN_HIT, entry.dmg);
        if (!entry.tgt.alive) {
          xp += XP_KILL_BASE + XP_KILL_PER_LV * entry.tgt.level;
          if (entry.tgt.key === 'WARLORD') xp += XP_BOSS_BONUS;
        }
        this._awardXp(entry.src, xp);
      }
      const last = this._combatIdx >= this._combatLog.length;
      this._actionAt = now + (last && !this._enemyCombatPending ? FINISH_DELAY : ACTION_DELAY);
      return;
    }

    /* every strike has landed — settle the outcome */
    if (this.sel) this.sel.acted = true;
    const hadEnemies = this.enemies.length;
    const hadPlayers = this.players.length;
    let posted = false;   // any kill / loot lines that need reading time
    /* log kills before filtering */
    for (const u of [...this.enemies, ...this.players]) {
      if (!u.alive) { this._addLog(fallsLine(u), '#ffd700'); posted = true; }
    }
    /* handle items from dead units */
    let itemsDropped = false;
    /* dead enemies — auto-loot to the killer if they have inventory space */
    const killer = this._combatAtk;
    for (const e of this.enemies) {
      if (!e.alive && e.inventory.length > 0) {
        for (const item of e.inventory) {
          if (killer && killer.isPlayer && killer.inventory.length < MAX_INVENTORY) {
            killer.inventory.push({ ...item });
            this._addLog(`${killer.name} loots ${item.name}!`, '#c0ff80');
            posted = true;
          } else {
            /* killer's inventory full — leave on ground */
            this.droppedItems.push({ item: { ...item }, x: e.x, y: e.y });
            itemsDropped = true;
          }
        }
        e.inventory = [];
      }
    }
    /* dead players — always drop items to the field */
    for (const p of this.players) {
      if (!p.alive && p.inventory.length > 0) {
        for (const item of p.inventory) {
          this.droppedItems.push({ item: { ...item }, x: p.x, y: p.y });
        }
        p.inventory = [];
        itemsDropped = true;
      }
    }
    const warlord = this.enemies.find(e => !e.alive && e.key === 'WARLORD');
    this.enemies = this.enemies.filter(e => e.alive);
    this.players = this.players.filter(p => p.alive);
    /* sound for kills */
    if (this.enemies.length < hadEnemies || this.players.length < hadPlayers) SFX.kill();
    /* the warlord's fall breaks the enemy army — the rest flee and the battle is won */
    if (warlord && this.enemies.length && this.players.some(p => p.key === 'LORD')) {
      this._addLog('Warlord defeated! The enemy flees!', '#ffd700');
      this.enemies = [];
      posted = true;
    }
    /* tutorial tips */
    if (this.tut && this.enemies.length < hadEnemies) this._tutShow('first_kill');
    if (this.tut && itemsDropped) this._tutShow('item_drop');

    if (this._enemyCombatPending) {
      /* resume enemy turn after enemy-initiated combat */
      this._enemyCombatPending = false;
      this.state = S_ENEMY_TURN;
      /* the last strike already had its full pause; kill/loot lines get their own */
      if (posted) this._actionAt = now + ACTION_DELAY;
      this._deselect();
      this._checkEnd();
    } else {
      /* player-initiated combat — return to idle */
      this.state = S_IDLE;
      this._deselect();
      this._checkEnd();
    }
  }

  /* ═══════════ ENEMY TURN ═══════════ */
  _endPlayerTurn() {
    SFX.turnEnd();
    this._addLog('Enemy phase', '#ff8060');
    this.players.forEach(p => p.reset());
    this._deselect();
    this.phase = 'enemy';
    this.state = S_ENEMY_TURN;
    this._eActions = null;
    this._eIdx = 0;
    this._actionAt = performance.now() + ACTION_DELAY;   // let "Enemy phase" register first
    this._tutShow('enemy_go');
    setTimeout(() => SFX.enemyPhase(), 300);
  }

  _stepEnemy() {
    if (!this._eActions) {
      this._eActions = planEnemyTurn(this.enemies, this.players, this.map);
      this._eIdx = 0;
    }
    const now = performance.now();
    if (now < this._actionAt) return;

    if (this._eIdx >= this._eActions.length) { this._startPlayerTurn(); return; }

    const a = this._eActions[this._eIdx++];
    if (!a.unit.alive) return;
    const from = { x: a.unit.x, y: a.unit.y };

    if (a.mx !== undefined) {
      const isOccupied = (x, y) =>
        this.enemies.some(e => e !== a.unit && e.alive && e.x === x && e.y === y) ||
        this.players.some(p => p.alive && p.x === x && p.y === y);

      if (!isOccupied(a.mx, a.my)) {
        a.unit.x = a.mx; a.unit.y = a.my;
      } else if (a.mx !== a.unit.x || a.my !== a.unit.y) {
        /* destination occupied at execution time — re-find best available tile */
        const target = a.target || { x: a.mx, y: a.my };
        const allUnits = [...this.enemies, ...this.players];
        const tiles = reachable(a.unit, this.map, allUnits);
        const [lo, hi] = a.unit.weapon.rng;
        let best = null, bestD = Infinity, bestAtk = false;
        for (const t of tiles) {
          if (isOccupied(t.x, t.y)) continue;
          const d = Math.abs(t.x - target.x) + Math.abs(t.y - target.y);
          const canAtk = d >= lo && d <= hi;
          if (canAtk && (!bestAtk || d < bestD)) { best = t; bestD = d; bestAtk = true; }
          else if (!bestAtk && d < bestD)         { best = t; bestD = d; }
        }
        if (best && (best.x !== a.unit.x || best.y !== a.unit.y)) {
          a.unit.x = best.x; a.unit.y = best.y;
        }
      }
    }

    /* an enemy that stays put costs no time; one that walks gets a beat so you
       can see it move, and its attack (if any) starts after that beat */
    if (a.unit.x !== from.x || a.unit.y !== from.y) this._actionAt = now + MOVE_DELAY;

    if ((a.type === 'attack' || a.type === 'move_attack') && a.target && a.target.alive) {
      if (inRange(a.unit, a.target.x, a.target.y)) {
        /* use the same combat animation as player attacks */
        this._enemyCombatPending = true;
        this._doCombat(a.unit, a.target);
      }
    }
  }

  _startPlayerTurn() {
    this.turn++;
    this.phase = 'player';
    this.state = S_IDLE;
    this._eActions = null;
    SFX.playerPhase();

    for (const u of [...this.players, ...this.enemies]) {
      if (!u.alive) continue;
      const t = this.map.at(u.x, u.y);
      if (t.heal) u.hp = Math.min(u.maxHp, u.hp + Math.max(1, Math.floor(u.maxHp * t.heal / 100)));
    }
    this.enemies.forEach(e => e.reset());

    /* snapshot first so the turn-header log entry carries a valid snap reference */
    this._takeSnapshot();
    this._addLog(`── Turn ${this.turn} ──`, '#707090');

    /* turn 2: player has seen the enemy phase — now introduce the play log */
    if (this.turn === 2) this._tutShow('log_intro');
  }

  /* ═══════════ LEVEL TRANSITION ═══════════ */

  _beginTransitionOut() {
    const alive = this.players.filter(p => p.alive);
    if (!alive.length) { this.floor++; this._startLevel(); return; }

    /* 3D: the party leaps off the board and out of the picture */
    if (this.ren.active3d) { this._beginLeapOut(alive); return; }

    /* Sort so rightmost units lead the march */
    alive.sort((a, b) => b.x - a.x);

    /* Pick a rally row — use the average y of alive units */
    const rallyY = Math.round(alive.reduce((s, u) => s + u.y, 0) / alive.length);

    /* Each walker has its own path: walk to rally row, then march right off-screen */
    const walkers = alive.map((u, i) => {
      const path = [];
      /* Phase 1: walk vertically to the rally row */
      let y = u.y;
      while (y !== rallyY) { path.push({ x: u.x, y }); y += y < rallyY ? 1 : -1; }
      /* Phase 2: march right off the screen */
      for (let x = u.x; x <= COLS + 2; x++) path.push({ x, y: rallyY });
      return { unit: u, path, pathIdx: 0, delay: i * 12 };
    });

    this.trans = { walkers, step: 0, speed: 8, dir: 'out' };
    this.state = S_TRANS_OUT;
    this._deselect();
    SFX.transitionMelody();
  }

  _beginTransitionIn() {
    const alive = this.players.filter(p => p.alive);
    const spawns = this.map.playerSpawns;
    if (!alive.length) { this.state = S_IDLE; return; }

    /* 3D: the party lands on the new board from the sky */
    if (this.ren.active3d) { this._beginLeapIn(alive, spawns); return; }

    /* Each walker has its own path: enter from the left, walk to their spawn */
    const walkers = alive.map((u, i) => {
      const sp = spawns[i % spawns.length];
      const path = [];
      const startX = -3 - i;  /* stagger off-screen start */
      const entryY = sp.y;
      /* Phase 1: march right to the spawn column */
      for (let x = startX; x <= sp.x; x++) path.push({ x, y: entryY });
      /* Phase 2: walk vertically to exact spawn if needed */
      if (entryY !== sp.y) {
        let y = entryY;
        while (y !== sp.y) { y += y < sp.y ? 1 : -1; path.push({ x: sp.x, y }); }
      }
      /* Place unit at off-screen start */
      u.x = startX; u.y = entryY;
      return { unit: u, path, pathIdx: 0, delay: i * 12 };
    });

    this.trans = { walkers, step: 0, speed: 8, dir: 'in' };
    this.state = S_TRANS_IN;
  }

  /* ── 3D level transitions: a leap off the old board, a landing on the new one ──
     Each unit follows a ballistic arc toward the right of the screen, so the jump
     reads the same from any camera angle: out of the picture on the way out, and
     down onto its starting tile on the way in. The unit's `jump` pose
     ({x, y, lift, dx, dz}) is what the 3D view draws. */
  _beginLeapOut(alive) {
    const [rx, rz] = this.ren.active3d.screenRight();
    const walkers = alive.map((u, i) => ({ unit: u, leap: 'out', sx: u.x, sy: u.y, rx, rz, delay: i * 10 }));
    this.trans = { walkers, step: 0, speed: 8, dir: 'out' };
    this.state = S_TRANS_OUT;
    this._deselect();
    SFX.transitionMelody();
  }

  _beginLeapIn(alive, spawns) {
    const [rx, rz] = this.ren.active3d.screenRight();
    const walkers = alive.map((u, i) => {
      const sp = spawns[i % spawns.length];
      u.x = sp.x; u.y = sp.y;                    /* the tile they will land on */
      const w = { unit: u, leap: 'in', sx: sp.x, sy: sp.y, rx, rz, delay: i * 10 };
      u.jump = this._leapPose(w, 0);             /* waiting up in the sky until their turn */
      return w;
    });
    this.trans = { walkers, step: 0, speed: 8, dir: 'in' };
    this.state = S_TRANS_IN;
  }

  /* where a leaping unit is at progress t (0..1) */
  _leapPose(w, t) {
    const DIST = 14, HEIGHT = 18;                /* ground distance covered, and height reached/dropped from */
    if (w.leap === 'out') {
      return { x: w.sx + w.rx * DIST * t, y: w.sy + w.rz * DIST * t, lift: HEIGHT * t * (2 - t), dx: w.rx, dz: w.rz };
    }
    return { x: w.sx - w.rx * DIST * (1 - t), y: w.sy - w.rz * DIST * (1 - t), lift: HEIGHT * (1 - t * t), dx: w.rx, dz: w.rz };
  }

  _stepTransition() {
    const tr = this.trans;
    if (!tr) return;
    tr.step++;

    let allDone = true;
    for (const w of tr.walkers) {
      const eff = tr.step - w.delay;

      /* 3D leap */
      if (w.leap) {
        if (w.gone) continue;
        allDone = false;
        if (eff <= 0) continue;
        const t = Math.min(1, eff / LEAP_FRAMES);
        w.unit.jump = this._leapPose(w, t);
        if (t >= 1) {
          w.gone = true;
          if (w.leap === 'in') w.unit.jump = null;     /* landed */
        }
        continue;
      }

      if (eff <= 0) { allDone = false; continue; }

      /* advance one tile every `speed` frames */
      if (eff % tr.speed === 0 && w.pathIdx < w.path.length - 1) {
        w.pathIdx++;
      }

      const pt = w.path[w.pathIdx];
      w.unit.x = pt.x;
      w.unit.y = pt.y;

      if (w.pathIdx < w.path.length - 1) allDone = false;
    }

    if (allDone) {
      if (tr.dir === 'out') {
        /* load next level, then animate in */
        this.floor++;
        this._startLevel();
        this._beginTransitionIn();
      } else {
        /* snap units to their spawn positions */
        const spawns = this.map.playerSpawns;
        this.players.filter(p => p.alive).forEach((u, i) => {
          const sp = spawns[i % spawns.length];
          u.x = sp.x; u.y = sp.y;
          u.jump = null;
        });
        this.trans = null;
        this.state = S_IDLE;
      }
    }
  }

  /* ═══════════ HELPERS ═══════════ */
  _select(u) {
    this._inspecting = false;
    this.sel = u;
    this.moveRange = reachable(u, this.map, [...this.players, ...this.enemies]);
    this.atkRange = null;
    this.preview = null;
    this.state = S_UNIT_SEL;
    this._tutShow('selected');
    /* tutorial: ranged unit tip */
    if (this.tut && (u.key === 'ARCHER' || u.key === 'MAGE')) this._tutShow('ranged');
  }

  _inspectEnemy(e) {
    this._inspecting = true;
    this.sel = e;
    /* show where the enemy can move */
    this.moveRange = reachable(e, this.map, [...this.players, ...this.enemies]);
    /* show all tiles this enemy could attack from any reachable tile */
    const atkSet = new Set();
    const [lo, hi] = e.weapon.rng;
    for (const t of this.moveRange) {
      for (let r = 0; r < ROWS; r++)
        for (let cl = 0; cl < COLS; cl++) {
          const d = Math.abs(t.x - cl) + Math.abs(t.y - r);
          if (d >= lo && d <= hi) atkSet.add(`${cl},${r}`);
        }
    }
    /* remove tiles already in moveRange so they don't double-highlight */
    for (const t of this.moveRange) atkSet.delete(`${t.x},${t.y}`);
    this.atkRange = [...atkSet].map(k => { const [x, y] = k.split(','); return { x: +x, y: +y }; });
    this.preview = null;
    /* stay in idle state — this is just an inspection, not a selection */
    this.state = S_IDLE;
  }

  _deselect() {
    this._inspecting = false;
    this.sel = null; this.moveRange = null; this.atkRange = null; this.preview = null;
    if (this.state !== S_WIN && this.state !== S_LOSE && this.state !== S_ENEMY_TURN && this.state !== S_COMBAT_ANIM &&
        this.state !== S_TRANS_OUT && this.state !== S_TRANS_IN)
      this.state = S_IDLE;
  }

  _showActionMenu() {
    const u = this.sel;
    this.menuPos = { x: u.x, y: u.y };
    const opts = [];

    if (u.weapon.heal) {
      const healTargets = this.players.filter(p => p.alive && p !== u && p.hp < p.maxHp && inRange(u, p.x, p.y));
      opts.push({ label: 'HEAL', action: 'heal', on: healTargets.length > 0 });
    } else {
      const targets = this.enemies.filter(e => e.alive && inRange(u, e.x, e.y));
      opts.push({ label: 'ATTACK', action: 'attack', on: targets.length > 0 });
    }

    /* STEAL — Thief-only, targets adjacent enemies with items */
    if (u.canSteal) {
      const stealTargets = this.enemies.filter(e => e.alive && e.inventory.length > 0 && inRange(u, e.x, e.y));
      opts.push({ label: 'STEAL', action: 'steal', on: stealTargets.length > 0 });
    }

    /* ITEM — use a consumable from inventory */
    const hasUsable = u.inventory.some(it => it.type === 'consumable');
    opts.push({ label: 'ITEM', action: 'item', on: hasUsable });

    opts.push({ label: 'WAIT', action: 'wait', on: true });
    opts.push({ label: 'BACK', action: 'back', on: true });

    this.menuOpts = opts;
    this.menuIdx = 0;
    this.state = S_ACTION_MENU;
    this.atkRange = this._atkTiles(u);
    SFX.menuOpen();
    /* tutorial: mention items on first action menu */
    if (hasUsable) this._tutShow('items');
  }

  _atkTiles(u) {
    const out = [];
    const [lo, hi] = u.weapon.rng;
    for (let r = 0; r < ROWS; r++)
      for (let cl = 0; cl < COLS; cl++) {
        const d = Math.abs(u.x - cl) + Math.abs(u.y - r);
        if (d >= lo && d <= hi) out.push({ x: cl, y: r });
      }
    return out;
  }

  _updatePreview(cx, cy) {
    if (this._healMode) {
      const tgt = this._playerAt(cx, cy);
      if (tgt && tgt !== this.sel && tgt.hp < tgt.maxHp && inRange(this.sel, cx, cy)) {
        const healAmt = Math.min(tgt.maxHp - tgt.hp, this.sel.mag + this.sel.weapon.mt + 10);
        this.preview = { heal: true, healer: this.sel, target: tgt, amount: healAmt };
      } else {
        this.preview = null;
      }
      return;
    }
    if (this._stealMode) {
      const tgt = this._enemyAt(cx, cy);
      if (tgt && inRange(this.sel, cx, cy) && tgt.inventory.length > 0) {
        const spdDiff = this.sel.spd - tgt.spd;
        const chance = Math.min(100, Math.max(20, 50 + spdDiff * 5));
        this.preview = { steal: true, thief: this.sel, target: tgt, item: tgt.inventory[0], chance };
      } else {
        this.preview = null;
      }
      return;
    }
    const tgt = this._enemyAt(cx, cy);
    if (tgt && inRange(this.sel, cx, cy)) {
      const dt = this.map.at(tgt.x, tgt.y);
      const at = this.map.at(this.sel.x, this.sel.y);
      const af = forecast(this.sel, tgt, dt);
      const df = canCounter(this.sel, tgt) ? forecast(tgt, this.sel, at) : null;
      this.preview = { atk: this.sel, def: tgt, af, df };
    } else {
      this.preview = null;
    }
  }

  _checkEnd() {
    const lord = this.players.find(p => p.key === 'LORD');
    if (!lord || !lord.alive) { this.state = S_LOSE; SFX.gameOverMelody(); return; }
    if (!this.enemies.some(e => e.alive)) { this.state = S_WIN; SFX.win(); return; }
  }

  _playerAt(x, y) { return this.players.find(u => u.alive && u.x === x && u.y === y); }
  _enemyAt(x, y)  { return this.enemies.find(u => u.alive && u.x === x && u.y === y); }

  /* ═══════════ INVENTORY ═══════════ */
  _pickupItems(u) {
    const toRemove = [];
    for (let i = 0; i < this.droppedItems.length; i++) {
      const d = this.droppedItems[i];
      if (d.x === u.x && d.y === u.y && u.inventory.length < MAX_INVENTORY) {
        u.inventory.push(d.item);
        toRemove.push(i);
        this._addLog(`${u.name} picks up ${d.item.name}`, '#c0ff80');
        SFX.select();
      }
    }
    if (toRemove.length > 0) this._tutShow('pickup');
    for (let i = toRemove.length - 1; i >= 0; i--) this.droppedItems.splice(toRemove[i], 1);
  }

  _openItemMenu() {
    const u = this.sel;
    const usable = u.inventory.filter(it => it.type === 'consumable');
    this._itemMenu = { items: usable, sel: 0, unit: u };
    /* build menu opts from items */
    this.menuOpts = [
      ...usable.map((it, i) => ({ label: it.name, action: 'use_item', idx: i, on: true })),
      { label: 'BACK', action: 'item_back', on: true },
    ];
    this.menuIdx = 0;
    this.state = S_ACTION_MENU;
  }

  _useItem(item, u) {
    switch (item.effect) {
      case 'heal_full':
        u.hp = u.maxHp; break;
      case 'heal_half':
        u.hp = Math.min(u.maxHp, u.hp + Math.floor(u.maxHp / 2)); break;
      case 'str_boost':
        u.str += 3; break;
      case 'spd_boost':
        u.spd += 3; break;
      case 'def_boost':
        u.def += 3; break;
    }
    /* remove from inventory */
    const idx = u.inventory.indexOf(item);
    if (idx >= 0) u.inventory.splice(idx, 1);
    this._addLog(`${u.name} uses ${item.name}`, '#80ff80');
    SFX.hit();
  }

  /* ═══════════ TEAM DRAFT ═══════════ */
  _beginDraft() {
    this._draftPool = [...DRAFT_POOL]; // ['FIGHTER','MAGE','ARCHER','HEALER','CAVALIER','KNIGHT']
    this._draftPicks = [];
    this._draftSel = 0;
    this.state = S_DRAFT;
  }

  _clickDraft(px, py) {
    const ren = this.ren;
    const bounds = ren._draftBounds;
    if (!bounds) return;

    /* check class card clicks */
    if (bounds.cards) {
      for (let i = 0; i < bounds.cards.length; i++) {
        const b = bounds.cards[i];
        if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) {
          const cls = this._draftPool[i];
          const idx = this._draftPicks.indexOf(cls);
          if (idx >= 0) {
            this._draftPicks.splice(idx, 1);
            SFX.menuBack();
          } else if (this._draftPicks.length < 3) {
            this._draftPicks.push(cls);
            SFX.select();
          }
          return;
        }
      }
    }

    /* check confirm button */
    if (bounds.confirm && this._draftPicks.length === 3) {
      const b = bounds.confirm;
      if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) {
        SFX.menuSelect();
        this.roster = ['LORD', ...this._draftPicks];
        this._startLevel();
      }
    }
  }

  /* ═══════════ POST-LEVEL BONUS ═══════════ */
  _beginBonus() {
    const opts = [];

    /* Option 1: Recruit a new unit (if team < 6) */
    const aliveCount = this.players.filter(p => p.alive).length;
    if (aliveCount < 6) {
      /* pick a random class not already on the team */
      const onTeam = new Set(this.players.map(p => p.key));
      const available = DRAFT_POOL.filter(k => !onTeam.has(k));
      if (available.length > 0) {
        const cls = available[Math.floor(Math.random() * available.length)];
        const info = CLASS_INFO[cls];
        opts.push({ label: 'RECRUIT', desc: `Add a ${info.name} to your team`, action: 'recruit', cls });
      }
    }

    /* Option 2: Strengthen — all units gain +1 level of stats */
    opts.push({ label: 'STRENGTHEN', desc: 'All units gain +1 level of stats', action: 'strengthen' });

    /* Option 3: Heal & Fortify — full heal + DEF boost */
    opts.push({ label: 'FORTIFY', desc: 'Full heal all units & +2 DEF', action: 'fortify' });

    this._bonusOpts = opts;
    this._bonusSel = 0;
    this.state = S_BONUS;
  }

  _clickBonus(px, py) {
    const bounds = this.ren._bonusBounds;
    if (!bounds || !bounds.cards) return;

    for (let i = 0; i < bounds.cards.length; i++) {
      const b = bounds.cards[i];
      if (px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h) {
        const opt = this._bonusOpts[i];
        if (!opt) return;
        SFX.menuSelect();

        if (opt.action === 'recruit') {
          const spawns = this.map.playerSpawns;
          /* find the first spawn position not already occupied by a live unit */
          const taken = new Set(this.players.map(p => `${p.x},${p.y}`));
          let sp = spawns.find(s => !taken.has(`${s.x},${s.y}`)) ?? spawns[spawns.length - 1];
          const lv = Math.max(1, this.floor);
          const u = new Unit(opt.cls, sp.x, sp.y, true, lv);
          this.players.push(u);
          /* add to roster so they persist across floors */
          if (this.roster) this.roster.push(opt.cls);
        } else if (opt.action === 'strengthen') {
          for (const u of this.players) {
            if (!u.alive) continue;
            u.levelUp();
          }
        } else if (opt.action === 'fortify') {
          for (const u of this.players) {
            if (!u.alive) continue;
            u.hp = u.maxHp;
            u.def += 2;
          }
        }

        /* proceed to next floor transition */
        this._beginTransitionOut();
        return;
      }
    }
  }

  /* ═══════════ VICTORY CHOICE ═══════════ */
  _clickVictory(px, py) {
    const btns = this.ren._victoryBtns;
    if (!btns) { this.floor = 0; this.state = S_TITLE; this.roster = null; return; }
    const hit = (b) => b && px >= b.x && px <= b.x + b.w && py >= b.y && py <= b.y + b.h;
    if (hit(btns.end))       { this.floor = 0; this.state = S_TITLE; this.roster = null; }
    else if (hit(btns.cont)) { this._continueQuest(); }
  }

  _continueQuest() {
    /* restart from floor 1 with the same party, fully healed */
    const alive = this.players.filter(p => p.alive);
    this.roster = alive.map(p => p.key);
    for (const p of alive) p.hp = p.maxHp;
    this.floor = 1;
    SFX.titleMelody();
    this._startLevel();
  }

  /* ═══════════ SAVE / LOAD ═══════════ */
  _saveGame() {
    try {
      const save = {
        floor:      this.floor,
        difficulty: this.difficulty,
        players: this.players.filter(p => p.alive).map(p => ({
          key: p.key,  name: p.name,  level: p.level,  xp: p.xp,
          hp: p.hp,    maxHp: p.maxHp,
          str: p.str,  mag: p.mag,  skl: p.skl,
          spd: p.spd,  lck: p.lck,  def: p.def,  res: p.res,  mov: p.mov,
          inventory: p.inventory.map(i => ({ ...i })),
        })),
      };
      localStorage.setItem('emblemtactics_save', JSON.stringify(save));
      this._hasSave = true;
    } catch (e) { /* quota exceeded or storage blocked */ }
  }

  _loadGame() {
    try {
      const raw = localStorage.getItem('emblemtactics_save');
      if (!raw) return;
      const save = JSON.parse(raw);
      this.floor      = save.floor      || 1;
      this.difficulty = save.difficulty || 'easy';
      /* reconstruct Unit objects then override stats from saved data */
      this.players = (save.players || []).map(pd => {
        const u = new Unit(pd.key, 0, 0, true, pd.level || 1);
        u.name  = pd.name;
        u.xp    = pd.xp || 0;
        u.hp    = pd.hp;    u.maxHp = pd.maxHp;
        u.str   = pd.str;   u.mag   = pd.mag;   u.skl = pd.skl;
        u.spd   = pd.spd;   u.lck   = pd.lck;   u.def = pd.def;
        u.res   = pd.res;   u.mov   = pd.mov;
        u.inventory = (pd.inventory || []).map(i => ({ ...i }));
        return u;
      });
      this.roster = (save.players || []).map(pd => pd.key);
      /* mark saved given-names as used so new units don't reuse them */
      markNamesUsed((save.players || []).map(pd => pd.name.split(' ').pop()));
      this._startLevel();
    } catch (e) {
      console.error('Failed to load save:', e);
    }
  }
}

/* boot — expose for debug */
window._game = new Game();
