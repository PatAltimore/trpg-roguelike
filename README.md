# Emblem Tactics – Roguelike TRPG

A tactical RPG with procedurally generated levels, inspired by Fire Emblem and roguelike games.

Try the [demo](https://pataltimore.github.io/trpg-roguelike/).

## Gameplay

- **Tactical combat** on a grid-based map with turn-based player/enemy phases
- **Procedural levels** generated via BSP (Binary Space Partitioning) — every floor is different
- **Weapon triangle**: Sword > Axe > Lance > Sword (hit/damage bonuses)
- **Team draft**: Choose 3 units from 7 classes to join your Lord before each run
- **Inventory system**: Units carry items — potions, tonics, and enemy loot drops
- **Post-floor bonuses**: After each floor, choose a reward (recruit, strengthen, or fortify)
- **Terrain effects**: Forests (+DEF/AVO), Forts (heal + DEF/AVO), Roads, Mountains, Water
- **Combat system**: Hit%, damage, critical hits, double attacks (speed-based), counter-attacks
- **Enemy AI**: Mix of aggressive and guard-mode enemies with threat range awareness

### 2D and 3D views
The map can be drawn flat (2D) or as a low-poly **3D isometric** board. The game starts in 3D on desktop and in 2D on phones and tablets; use the **2D | 3D** switch in the bar above the map (or press **V**) to change. Clicking, hovering, move/attack ranges and the play log all work the same in both views, and your choice is remembered.

In 3D you can move the camera:
- **Mouse wheel** zooms toward the cursor. **Drag the board** to pan it; **drag in the space around it** to rotate and tilt the view. (Shift-drag or middle-drag always pans.)
- The buttons on the right of that bar (it sits over the map only) rotate in quarter turns, tilt, zoom in/out, and reset the view.
- Keys: **Q** / **E** rotate, **+** / **-** zoom, **R** resets.

The 3D view loads [three.js](https://threejs.org) from a CDN on first use; if it can't load, the game stays in 2D.

### Controller support
Plug in or pair a gamepad (wired or Bluetooth) and press any button: the game shows a cursor and button hints. Tested layout: **8BitDo** pads in Switch (S) or Xbox (X) mode; for the Nintendo-style button labels the game treats the **right** face button as **A**. If your pad's A/B come out swapped, squeeze both sticks (L3 + R3) to swap them; the choice is remembered. Add `?padDebug=1` to the address to see what the browser reports for a pad.

| Control | Action |
|---|---|
| D-pad / left stick | Jump the cursor to the next valid tile in that direction: a unit when browsing, a reachable tile when moving, a legal target when attacking. In 3D, directions follow the camera. |
| **A** | Select / move here / choose / confirm |
| **B** | Cancel, undo a move, close a screen |
| **L** / **R** | Step to the previous / next unit that can still act |
| **Start** | End turn (press twice to confirm) |
| **Select** | Browse the play history (D-pad to browse, **A** to rewind, **B** to close) |

The title, team draft, rewards and victory screens use the D-pad to move a highlight between buttons and cards, and **A** to choose. The mouse takes over again as soon as you move it. Camera controls on the pad are not in yet.

## Classes

### Player Classes
| Class | Weapon | Range | Specialty |
|-------|--------|-------|-----------|
| Lord | Sword | 1 | Balanced leader — if the Lord falls, it's game over |
| Fighter | Axe | 1 | High HP & STR, slow but hits hard |
| Mage | Fire | 1-2 | Ranged magic, fragile but strong vs RES |
| Archer | Bow | 2 | High SKL, no melee capability |
| Healer | Staff | 1 | Heals allies instead of attacking |
| Cavalier | Javelin | 1-2 | High MOV (7), balanced melee/ranged |
| Knight | Lance | 1 | Massive DEF, low SPD — a wall |
| Thief | Dagger | 1 | Fast & lucky, can steal items from enemies |

### Enemy Types
| Class | Weapon | Notes |
|-------|--------|-------|
| Soldier | Lance | Balanced frontline |
| Brigand | Axe | High STR bruiser |
| Dark Mage | Thunder | Ranged magic attacker |
| Archer | Bow | Range 2 threat |
| Warlord | Dark | Final boss — always aggressive |

## Inventory & Items

Every unit starts with a **Potion** (full HP restore). Enemies may carry items that drop as loot when defeated — move onto the glowing chest to pick them up.

| Item | Effect |
|------|--------|
| Potion | Restores all HP |
| Vulnerary | Restores 50% HP |
| Str Tonic | +3 STR for the floor |
| Spd Tonic | +3 SPD for the floor |
| Shield | +3 DEF for the floor |

- Use items via the **ITEM** option in the action menu (consumes your turn)
- **Thief** units can **STEAL** items from adjacent enemies (SPD-based success chance)
- Max 4 items per unit

## How to Play

1. **Draft your team** — pick 3 classes to join your Lord
2. **Select** a blue player unit by clicking it
3. **Move** by clicking a highlighted (blue) tile
4. **Choose action**: Attack, Heal, Steal, Item, or Wait
5. When attacking, hover over enemies to see the **combat forecast**
6. Click **END TURN** when all units have acted
7. Survive the enemy phase and repeat!
8. **Click enemies** in idle mode to inspect their move/attack ranges
9. **Clear floors** to choose a bonus reward and advance

### Tips
- HP does **not** auto-heal between floors — use Healers, Forts, Potions, or choose the Fortify bonus
- Weapon triangle gives +15 hit and +1 damage when you have advantage
- Forests grant DEF+1 and AVO+15 — use them for cover
- Forts grant DEF+2, AVO+20, and heal 10% HP each turn
- Units with 4+ more SPD than the defender attack twice

## Running Locally

Serve the project root with any static HTTP server:

```bash
# Python (with cache-busting)
python server.py

# Or any static server
python -m http.server 8080
npx serve -l 8080
```

Then open `http://localhost:8080` in a browser.

## Deploy to GitHub Pages

1. In the repository, go to **Settings → Pages** and set **Source** to **GitHub Actions**
2. Push to `main` — the `.github/workflows/pages.yml` workflow publishes `index.html` and `js/` automatically

The site is served at `https://<user>.github.io/<repo>/`.

## Tech Stack

- HTML5 Canvas for rendering (8-bit pixel art style)
- three.js (loaded on demand from a CDN) for the optional 3D isometric view
- Vanilla ES Modules (no build step, no dependencies)
- Web Audio API for procedural 8-bit sound effects
- Press Start 2P font for retro aesthetics
- BSP tree algorithm for procedural dungeon generation
- Touch support with pinch-zoom and pan for mobile
