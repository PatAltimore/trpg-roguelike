/* Wired / Bluetooth controller input, via the browser's Gamepad API.

   Pairing a Bluetooth pad is the operating system's job; the browser then exposes it
   exactly like a wired one. This file turns the pad's raw buttons and sticks into a
   handful of semantic actions ('up', 'confirm', 'cancel', ...) and hands them to the
   game (see padcontrol.js for what each one does in each game state).

   Layout notes
   - Buttons use the W3C "standard gamepad" order: face buttons 0 (bottom), 1 (right),
     2 (left), 3 (top); 4/5 shoulders, 8 Select/Back, 9 Start, 10/11 stick clicks,
     12-15 D-pad up/down/left/right.
   - Nintendo-style pads (8BitDo, Switch Pro...) label the face buttons differently from
     Xbox ones: "A" is the RIGHT button there, "B" the bottom one. Confirm is always the
     button labelled A, so confirm is index 1 on a Nintendo-style pad and index 0 on an
     Xbox-style one. The layout is guessed from Gamepad.id; squeezing both stick buttons
     (L3 + R3) swaps it, and the choice is remembered.
   - Some pads (8BitDo in D-input mode, certain Android/Firefox combinations) report no
     "standard" mapping and put the D-pad on a hat axis; that is decoded as a fallback.

   The Gamepad API has no change events, so this polls every animation frame, starting at
   page load: Chrome won't report an already-paired pad until its first button press, and
   that press has to find the poll already running. */

const STICK_ON = 0.6;        // a stick counts as pushed past this...
const STICK_OFF = 0.35;      // ...and stays pushed until it falls below this
const REPEAT_DELAY = 320;    // ms a direction is held before it starts repeating
const REPEAT_RATE = 110;     // ms between repeats after that
const LAYOUT_KEY = 'emblemtactics_pad_layout';
const NINTENDO_ID = /8bitdo|nintendo|switch|pro controller|057e|2dc8/i;

const DIRS = ['up', 'down', 'left', 'right'];
const BTN = { SHOULDER_L: 4, SHOULDER_R: 5, SELECT: 8, START: 9, L3: 10, R3: 11, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 };

/* a button is down if the browser says pressed, or its analog value is past half travel */
function isDown(pad, i) {
  const b = pad.buttons[i];
  return !!b && (b.pressed || b.value > 0.5);
}

/* the pad that is actually being used: one with a held button or pushed axis, else the first */
function pickPad(pads) {
  let fallback = null;
  for (const p of pads) {
    if (!p) continue;
    if (!fallback) fallback = p;
    if (Array.from(p.axes).some(a => Math.abs(a) > 0.05)) return p;
    if (Array.from(p.buttons).some(b => b && b.pressed)) return p;
  }
  return fallback;
}

/* a D-pad reported as a hat on axis 9: -1 up, then clockwise in steps of 2/7; ~1.29 at rest */
function hatDirections(v) {
  if (v === undefined || v > 1.1) return [];
  const i = Math.round((v + 1) / (2 / 7)) % 8;
  return [['up'], ['up', 'right'], ['right'], ['down', 'right'], ['down'], ['down', 'left'], ['left'], ['up', 'left']][i] || [];
}

export class GamepadInput {
  /* onAction(name) gets each semantic action; onNotice(text) gets connect / layout messages */
  constructor(onAction, onNotice) {
    this.onAction = onAction;
    this.onNotice = onNotice || (() => {});
    this.connected = false;
    this.nintendo = false;
    this.id = '';
    this.prev = {};                // button index -> down last frame
    this.dir = {};                 // direction -> {since, last} while held
    this.stick = { x: 0, y: 0 };   // which way the left stick is considered pushed (-1, 0, 1)
    this.debugEl = /[?&]padDebug=1/.test(location.search) ? this._makeDebug() : null;

    window.addEventListener('gamepaddisconnected', () => {
      this._reset();
      this.onNotice('Controller disconnected');
    });
  }

  _reset() {
    this.prev = {};
    this.dir = {};
    this.stick = { x: 0, y: 0 };
    this.connected = false;
    this.id = '';
  }

  /* which face-button layout to use: a saved choice wins, otherwise guess from the pad's id */
  _detectNintendo(pad) {
    try {
      const saved = localStorage.getItem(LAYOUT_KEY);
      if (saved === 'nintendo') return true;
      if (saved === 'xbox') return false;
    } catch (e) { /* no storage */ }
    return NINTENDO_ID.test(pad.id);
  }

  _toggleLayout() {
    this.nintendo = !this.nintendo;
    try { localStorage.setItem(LAYOUT_KEY, this.nintendo ? 'nintendo' : 'xbox'); } catch (e) { /* no storage */ }
    this.onNotice(this.nintendo ? 'Buttons: Nintendo layout (A = right button)' : 'Buttons: Xbox layout (A = bottom button)');
  }

  poll(now) {
    let pads = [];
    try { pads = navigator.getGamepads ? Array.from(navigator.getGamepads()) : []; } catch (e) { return; }
    const pad = pickPad(pads);
    if (!pad || pad.connected === false) {
      if (this.connected) this._reset();
      this._debug(null, pads);
      return;
    }

    if (pad.id !== this.id) {                                  /* a (new) pad shows up */
      this.id = pad.id;
      this.nintendo = this._detectNintendo(pad);
      this.connected = true;
      const std = pad.mapping === 'standard' ? '' : ' (non-standard layout)';
      this.onNotice(`Controller connected${std}: ${this.nintendo ? 'A = right button' : 'A = bottom button'}. Squeeze both sticks to swap A/B.`);
    }
    this.connected = true;
    this._debug(pad, pads);

    const down = i => isDown(pad, i);
    const edge = i => down(i) && !this.prev[i];
    const confirmIdx = this.nintendo ? 1 : 0, cancelIdx = this.nintendo ? 0 : 1;

    /* L3 + R3 together swap the A/B layout (and swallow any other action that frame) */
    if (down(BTN.L3) && down(BTN.R3) && !(this.prev[BTN.L3] && this.prev[BTN.R3])) {
      this._toggleLayout();
      this._remember(pad);
      return;
    }
    if (down(BTN.L3) && down(BTN.R3)) { this._remember(pad); return; }

    if (edge(confirmIdx)) this.onAction('confirm');
    if (edge(cancelIdx)) this.onAction('cancel');
    if (edge(BTN.SHOULDER_L)) this.onAction('prev');
    if (edge(BTN.SHOULDER_R)) this.onAction('next');
    if (edge(BTN.START)) this.onAction('start');
    if (edge(BTN.SELECT)) this.onAction('select');

    /* left stick -> a pushed direction, with hysteresis so it doesn't flicker at the threshold */
    const ax = pad.axes[0] || 0, ay = pad.axes[1] || 0;
    const sx = Math.abs(ax) > (this.stick.x ? STICK_OFF : STICK_ON) ? Math.sign(ax) : 0;
    const sy = Math.abs(ay) > (this.stick.y ? STICK_OFF : STICK_ON) ? Math.sign(ay) : 0;
    /* only the dominant axis counts, so a diagonal push doesn't fire two moves */
    const horiz = sx && (!sy || Math.abs(ax) >= Math.abs(ay));
    const vert = sy && !horiz;
    this.stick = { x: horiz ? sx : 0, y: vert ? sy : 0 };

    const held = { up: false, down: false, left: false, right: false };
    if (down(BTN.UP)) held.up = true;
    if (down(BTN.DOWN)) held.down = true;
    if (down(BTN.LEFT)) held.left = true;
    if (down(BTN.RIGHT)) held.right = true;
    if (this.stick.y < 0) held.up = true;
    if (this.stick.y > 0) held.down = true;
    if (this.stick.x < 0) held.left = true;
    if (this.stick.x > 0) held.right = true;
    if (pad.mapping !== 'standard' && pad.axes.length >= 10) for (const d of hatDirections(pad.axes[9])) held[d] = true;

    for (const d of DIRS) {
      if (!held[d]) { delete this.dir[d]; continue; }
      const s = this.dir[d];
      if (!s) {                                                /* just pushed */
        this.dir[d] = { since: now, last: now };
        this.onAction(d);
      } else if (now - s.since > REPEAT_DELAY && now - s.last > REPEAT_RATE) {   /* held: repeat */
        s.last = now;
        this.onAction(d);
      }
    }
    this._remember(pad);
  }

  _remember(pad) {
    for (let i = 0; i < pad.buttons.length; i++) this.prev[i] = isDown(pad, i);
  }

  /* ?padDebug=1: a live readout of what the controller reports, for identifying a new pad's layout */
  _makeDebug() {
    const el = document.createElement('pre');
    el.style.cssText = 'position:fixed;left:4px;bottom:4px;z-index:9999;margin:0;padding:4px 6px;' +
      'background:rgba(0,0,0,.75);color:#0f0;font:11px monospace;max-width:90vw;pointer-events:none;white-space:pre-wrap';
    document.body.appendChild(el);
    return el;
  }

  _debug(pad, pads) {
    if (!this.debugEl) return;
    if (!pad) {
      this.debugEl.textContent = `GAMEPAD: none reported (slots=${pads.length}). Click the page, then press a button.`;
      return;
    }
    const axes = Array.from(pad.axes).map(a => a.toFixed(2)).join(' ');
    const btns = Array.from(pad.buttons).map((b, i) => (b.pressed || b.value > 0.5 ? i : '')).join(' ').replace(/\s+/g, ' ');
    this.debugEl.textContent =
      `PAD ${pad.index} mapping=${pad.mapping || '(none)'} nintendo=${this.nintendo}\n${pad.id}\n` +
      `axes: ${axes}\nbuttons down: ${btns}`;
  }
}
