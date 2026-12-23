/* What the controller does in each game state.

   gamepad.js turns the raw pad into semantic actions ('up', 'confirm', 'cancel', 'prev',
   'next', 'start', 'select'); this file maps them onto the game's existing click and menu
   handlers, so the controller can never do anything the mouse can't.

   The board cursor does not move tile by tile: it JUMPS to the next valid tile in the
   direction pushed — a unit when browsing, a reachable tile when moving, a legal target
   when attacking — so every press lands somewhere useful. Other screens (title, team
   draft, rewards, victory) move a highlighted focus between their buttons and cards. */

import {
  S_TITLE, S_IDLE, S_UNIT_SEL, S_ACTION_MENU, S_ATK_SELECT,
  S_WIN, S_LOSE, S_VICTORY, S_DRAFT, S_BONUS,
} from './constants.js';
import { inRange } from './combat.js';
import { SFX } from './audio.js';

const END_TURN_WINDOW = 3000;   // ms Start stays armed after its first press

const SCREEN_STATES = new Set([S_TITLE, S_DRAFT, S_BONUS, S_VICTORY]);
const BOARD_STATES = new Set([S_IDLE, S_UNIT_SEL, S_ATK_SELECT]);

export class PadControl {
  constructor(game) {
    this.g = game;
    this.focus = 0;            // focused button/card on the non-board screens
    this.armedUntil = 0;       // End Turn: performance.now() before which a second Start press ends the turn
    this._key = '';
  }

  get armed() { return performance.now() < this.armedUntil; }

  /* ───────── per-frame upkeep ───────── */
  /* When the situation changes (a new screen, a menu opening, attack-select starting...), put the
     cursor or focus somewhere sensible; otherwise keep the board cursor on a valid tile. */
  update() {
    const g = this.g;
    if (!g.padMode) return;
    const key = [g.state, !!g._historyView, !!g._atkConfirm, !!g._healMode, !!g._stealMode, !!g._itemMenu].join('|');
    if (key !== this._key) {
      this._key = key;
      this.focus = 0;
      this.armedUntil = 0;
      this._enter();
    } else if (BOARD_STATES.has(g.state) && !g._historyView && !g._atkConfirm) {
      const tiles = this._tiles();
      if (tiles && tiles.length && !tiles.some(t => t.x === g.cur.x && t.y === g.cur.y)) this._snapCursor();
    }
  }

  _enter() {
    const g = this.g;
    if (g._historyView || g._atkConfirm) return;
    if (BOARD_STATES.has(g.state)) this._snapCursor();
    else if (g.state === S_ACTION_MENU) this._fixMenuIdx();
  }

  /* ───────── actions from the controller ───────── */
  action(a) {
    const g = this.g;
    if (!g.padMode) {                            // the first press after using the mouse just shows the cursor / focus
      g.padMode = true;
      this._key = '';
      this.update();
      return;
    }
    if (a !== 'start') this.armedUntil = 0;     // anything but a second Start cancels End Turn

    if (g._atkConfirm) return this._attackConfirm(a);
    if (g._historyView) return this._history(a);
    if (SCREEN_STATES.has(g.state)) return this._screen(a);
    if (g.state === S_WIN || g.state === S_LOSE) return this._endScreen(a);
    if (g.state === S_ACTION_MENU) return this._menu(a);
    if (BOARD_STATES.has(g.state)) return this._board(a);
    /* enemy turn, combat, level transitions: nothing to do */
  }

  /* ───────── attack confirmation overlay ───────── */
  _attackConfirm(a) {
    const g = this.g;
    if (a === 'confirm' || a === 'start') {
      const { atk, def } = g._atkConfirm;
      g._atkConfirm = null;
      g._doCombat(atk, def);
    } else if (a === 'cancel') {
      g._cancel();
    }
  }

  /* ───────── browsing the play history (rewind) ───────── */
  _history(a) {
    const g = this.g;
    if (a === 'up' || a === 'left') g._historyNavigate(-1);
    else if (a === 'down' || a === 'right') g._historyNavigate(1);
    else if (a === 'confirm') { if (g.rewindsLeft > 0) g._restoreSnapshot(g._historyView.snap); }
    else if (a === 'cancel' || a === 'select') g._cancel();
  }

  _openHistory() {
    const g = this.g;
    const entry = [...(g.playLog || [])].reverse().find(e => e.snap);
    if (!entry) return;
    g._historyView = { snap: entry.snap, entry };
    g._tutShow('rewind_how');
    SFX.select();
  }

  /* ───────── title, draft, rewards, victory: move a focus between buttons ───────── */
  _focusRects() {
    const g = this.g, ren = g.ren;
    if (g.state === S_TITLE) {
      return Object.values(ren._titleBtns || {}).filter(Boolean).sort((a, b) => a.y - b.y || a.x - b.x);
    }
    if (g.state === S_DRAFT) {
      const b = ren._draftBounds;
      return b ? [...(b.cards || []), b.confirm].filter(Boolean) : [];
    }
    if (g.state === S_BONUS) {
      const b = ren._bonusBounds;
      return b ? (b.cards || []).filter(Boolean) : [];
    }
    if (g.state === S_VICTORY) return Object.values(ren._victoryBtns || {}).filter(Boolean);
    return [];
  }

  /* the rectangle to highlight, or null (the renderer draws it) */
  focusRect() {
    if (!this.g.padMode || !SCREEN_STATES.has(this.g.state) || this.g._historyView) return null;
    const rects = this._focusRects();
    if (!rects.length) return null;
    return rects[Math.min(this.focus, rects.length - 1)];
  }

  _screen(a) {
    const g = this.g;
    const rects = this._focusRects();
    if (!rects.length) return;
    this.focus = Math.min(this.focus, rects.length - 1);
    if (a === 'confirm' || a === 'start') {
      const r = rects[this.focus];
      g._clickAt(r.x + r.w / 2, r.y + r.h / 2);
    } else if (a === 'up' || a === 'down' || a === 'left' || a === 'right') {
      const centres = rects.map((r, i) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2, i }));
      const from = centres[this.focus];
      const next = this._nearest(from, centres.filter(c => c.i !== this.focus), this._screenVec(a));
      if (next) { this.focus = next.i; SFX.select(); }
    }
  }

  /* victory / game over: any confirm continues; Select reviews the history (so a rewind is still possible) */
  _endScreen(a) {
    const g = this.g;
    if (a === 'confirm' || a === 'start') g._clickAt(-1, -1);
    else if (a === 'select') this._openHistory();
  }

  /* ───────── action menu (and the item list) ───────── */
  _fixMenuIdx() {
    const g = this.g;
    if (!g.menuOpts[g.menuIdx] || !g.menuOpts[g.menuIdx].on) {
      const first = g.menuOpts.findIndex(o => o.on);
      g.menuIdx = first < 0 ? 0 : first;
    }
  }

  _menu(a) {
    const g = this.g, n = g.menuOpts.length;
    if (a === 'up' || a === 'down') {
      const step = a === 'down' ? 1 : -1;
      let i = g.menuIdx;
      for (let k = 0; k < n; k++) {
        i = (i + step + n) % n;
        if (g.menuOpts[i].on) { g.menuIdx = i; SFX.select(); break; }
      }
    } else if (a === 'confirm') {
      this._fixMenuIdx();
      g._chooseMenu(g.menuIdx);
    } else if (a === 'cancel') {
      if (g._itemMenu) {                       // leave the item list, not the whole action
        const back = g.menuOpts.findIndex(o => o.action === 'item_back');
        if (back >= 0) { g._chooseMenu(back); return; }
      }
      g._cancel();                             // otherwise: undo the move
    }
  }

  /* ───────── the board ───────── */
  _board(a) {
    const g = this.g;
    if (a === 'up' || a === 'down' || a === 'left' || a === 'right') this._move(a);
    else if (a === 'confirm') g._clickAt(-1, -1, { cx: g.cur.x, cy: g.cur.y });
    else if (a === 'cancel') {
      if (g.state === S_IDLE) { if (g._inspecting) { g._deselect(); SFX.menuBack(); } }
      else g._cancel();
    }
    else if (a === 'prev' || a === 'next') this._cycle(a === 'next' ? 1 : -1);
    else if (a === 'start') this._endTurn();
    else if (a === 'select' && g.state === S_IDLE) this._openHistory();
  }

  /* End Turn can't be undone, so the first Start only arms it; a second press within a few seconds does it */
  _endTurn() {
    const g = this.g;
    if (g.phase !== 'player' || (g.state !== S_IDLE && g.state !== S_UNIT_SEL)) return;
    if (this.armed) {
      this.armedUntil = 0;
      g._endPlayerTurn();
    } else {
      this.armedUntil = performance.now() + END_TURN_WINDOW;
      SFX.menuOpen();
    }
  }

  /* L / R: step through the units that can still act */
  _cycle(dir) {
    const g = this.g;
    if (g.state === S_ATK_SELECT) return;
    const ready = g.players.filter(p => p.alive && !p.done);
    if (!ready.length) return;
    const from = g.state === S_UNIT_SEL ? g.sel : ready.find(p => p.x === g.cur.x && p.y === g.cur.y);
    let i = ready.indexOf(from);
    i = i < 0 ? (dir > 0 ? 0 : ready.length - 1) : (i + dir + ready.length) % ready.length;
    const u = ready[i];
    if (g.state === S_UNIT_SEL) { SFX.select(); g._select(u); }
    else SFX.select();
    g._setCursor(u.x, u.y);
  }

  /* every tile the cursor may rest on in the current state */
  _tiles() {
    const g = this.g;
    if (g.state === S_IDLE) {
      return [...g.players, ...g.enemies].filter(u => u.alive).map(u => ({ x: u.x, y: u.y }));
    }
    if (g.state === S_UNIT_SEL) return (g.moveRange || []).map(t => ({ x: t.x, y: t.y }));
    if (g.state === S_ATK_SELECT && g.sel) {
      const pool = g._healMode ? g.players.filter(u => u !== g.sel && u.hp < u.maxHp)
                 : g._stealMode ? g.enemies.filter(e => e.inventory.length > 0)
                 : g.enemies;
      return pool.filter(u => u.alive && inRange(g.sel, u.x, u.y)).map(u => ({ x: u.x, y: u.y }));
    }
    return null;
  }

  _move(a) {
    const g = this.g;
    const tiles = this._tiles();
    if (!tiles || !tiles.length) return;
    const next = this._nearest(g.cur, tiles, this._boardVec(a));
    if (next && (next.x !== g.cur.x || next.y !== g.cur.y)) {
      SFX.select();
      g._setCursor(next.x, next.y);
    }
  }

  /* put the cursor on the most useful valid tile for the current state */
  _snapCursor() {
    const g = this.g;
    const tiles = this._tiles();
    if (!tiles || !tiles.length) return;
    let pool = tiles, anchor = g.cur;
    if (g.state === S_IDLE) {
      const ready = g.players.filter(p => p.alive && !p.done).map(p => ({ x: p.x, y: p.y }));
      if (ready.length) pool = ready;
    } else if (g.state === S_UNIT_SEL && g.sel) {
      anchor = g.sel;
    } else if (g.state === S_ATK_SELECT && g.sel) {
      anchor = g.sel;
    }
    let best = pool[0], bd = Infinity;
    for (const t of pool) {
      const d = Math.abs(t.x - anchor.x) + Math.abs(t.y - anchor.y);
      if (d < bd) { bd = d; best = t; }
    }
    g._setCursor(best.x, best.y);
  }

  /* ───────── direction helpers ───────── */
  /* On screen, "up" is up. On the 3D board it means away from the camera, so directions follow the view. */
  _boardVec(a) {
    const g = this.g, v3 = g.ren._v3;
    const up = v3 ? v3.screenUp() : [0, -1];
    const right = v3 ? v3.screenRight() : [1, 0];
    return { up, down: [-up[0], -up[1]], right, left: [-right[0], -right[1]] }[a];
  }

  _screenVec(a) {
    return { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[a];
  }

  /* The candidate best reached by pushing from `from` along unit vector `vec`: nearest ahead, with
     sideways offset counting double so it favours what is really in line. Past the last one it
     wraps round to the far end. */
  _nearest(from, candidates, vec) {
    let best = null, bestScore = Infinity, far = null, farAlong = Infinity;
    for (const c of candidates) {
      const dx = c.x - from.x, dy = c.y - from.y;
      if (!dx && !dy) continue;
      const along = dx * vec[0] + dy * vec[1];
      const across = Math.abs(dx * vec[1] - dy * vec[0]);
      if (along > 0.01) {
        const score = along + 2 * across;
        if (score < bestScore) { bestScore = score; best = c; }
      } else if (along < farAlong || (along === farAlong && far && across < far.across)) {
        farAlong = along; far = Object.assign({ across }, c);
      }
    }
    return best || far;
  }

  /* ───────── what to show the player ───────── */
  hints() {
    const g = this.g;
    if (g._atkConfirm) return [['A', 'Attack'], ['B', 'Cancel']];
    if (g._historyView) return [['D-pad', 'Browse'], ['A', g.rewindsLeft > 0 ? 'Rewind' : 'No rewinds left'], ['B', 'Close']];
    switch (g.state) {
      case S_TITLE: case S_DRAFT: case S_BONUS: case S_VICTORY:
        return [['D-pad', 'Move'], ['A', 'Choose']];
      case S_WIN: return [['A', 'Continue'], ['Select', 'History']];
      case S_LOSE: return [['A', 'Restart'], ['Select', 'History']];
      case S_ACTION_MENU: return [['Up/Down', 'Choose'], ['A', 'Select'], ['B', g._itemMenu ? 'Back' : 'Undo move']];
      case S_ATK_SELECT: return [['D-pad', 'Target'], ['A', 'Confirm'], ['B', 'Back']];
      case S_UNIT_SEL: return [['D-pad', 'Tile'], ['A', 'Move here'], ['L/R', 'Other unit'], ['B', 'Deselect']];
      case S_IDLE: return [['D-pad', 'Cursor'], ['A', 'Select'], ['L/R', 'Next unit'], ['Start', 'End turn'], ['Select', 'History']];
      default: return [];
    }
  }
}
