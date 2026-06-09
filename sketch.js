/*
   Snooker (p5.js + Matter.js)

  What this does:
  - Draws a snooker table that scales from the canvas size using the brief’s ratios.
  - Uses Matter.js for ball physics + cushion collisions + pocket detection.
  - Has 3 modes (1/2/3) for different ball setups.
  - Lets you place the cue ball inside the D, aim, and shoot (drag or space).
  - Includes required animations: trails, impact ring, pocket “sink” animation.
  - Novel extension: ghost cue path + predicted target travel direction.

  Controls:
  - 1 / 2 / 3 : change mode
  - Click     : place cue ball inside D (when prompted)
  - Mouse     : aim
  - Drag cue  : drag backwards from cue ball to set power, release to shoot
  - Shift     : fine aim (slower smoothing)
  - ↑ / ↓     : keyboard power adjust
  - Space     : shoot (uses keyboard power)
  - G         : toggle ghost prediction
  - R         : reset current mode
*/

/*
  COMMENTARY ON THE IMPLEMENTATION:

  I built the table from a single geometry function so the whole scene stays centred and scales properly. The brief’s ratios are enforced directly in code: tableWidth = tableLength/2, ballDiameter = tableWidth/36, pocketDiameter = 1.5*ballDiameter. From those numbers I derive the baulk line position and the D radius, then use the same geometry for both drawing and physics so the visuals match what the engine is simulating.

  For physics, each ball is a Matter.js circle body with high restitution to keep collisions lively, and the slowing-down behaviour is handled using frictionAir (global damping) which is stable for a top-down snooker table. Cushions are separate static rectangle bodies with slightly lower restitution so rails don’t feel “too springy”. After each update step I snap tiny velocities to zero to avoid endless drifting caused by floating point noise.

  The app runs as a simple state machine: PLACE_CUE_BALL → AIM → SHOT. The cue ball is not spawned until the user clicks inside the D. The D check enforces: (1) cue ball centre stays at least one radius away from table edges (so it’s fully on the felt), (2) the point is inside the semicircle radius, and (3) it is on the baulk side of the baulk line. I also prevent placing the cue ball on top of another ball.

  Mode 1 is the standard setup: coloured balls on their spots and reds created using nested loops to build a triangle. Mode 2 uses clustered random placement for reds while checking overlap and safe-table padding. Mode 3 recreates the practice diagram by placing colours on their spots and generating a “T” of reds aligned toward the black.

  For user input, aiming is mouse-based with smoothing, Shift enables finer control, and shot strength can be set either via drag distance (projected onto the aim axis) or keyboard power. When shooting, I set an initial velocity on the cue ball (impulse-like) rather than applying a single-frame force, because it’s more predictable and easier to control.

  The required animations are: (a) per-ball fading trails, (b) an expanding impact ring on strike, and (c) pocketing as a shrink-and-lerp animation with a pocket pulse. The novel extension is a “ghost prediction”: a dotted ray cast from the cue ball, analytically clipped to the table rectangle, and tested against other balls using ray–circle intersection with a 2R collision radius. If a hit is predicted, a second dotted line shows the target ball’s expected travel direction based on the collision normal, scaled by shot strength and how head-on the hit is.
*/

const { Engine, World, Bodies, Body, Sleeping } = Matter;

/* Global state + constants */

let engine, world;
let table = null;

let cushionBodies = [];
let balls = [];
let pockets = [];

// Simple state machine (keeps input logic clean)
const GameState = Object.freeze({
  PLACE_CUE_BALL: "PLACE_CUE_BALL",
  AIM: "AIM",
  SHOT: "SHOT",
});
let gameState = GameState.PLACE_CUE_BALL;

let mode = 1;

// aim angles (smoothed so the cue doesn’t “jitter”)
let aimAngle = 0;
let aimAngleSmoothed = 0;

// keyboard power
let shotPower = 0.012;

// visual FX buffers
let lastStrikeFX = [];
let potAnimations = [];

// drag-to-shoot
let isCueDragging = false;
let dragAimAngle = 0;
let dragPullPx = 0;

const DRAG_MAX_PX = 170;
const POWER_MIN = 0.002;
const POWER_MAX = 0.045;

const SHOT_SPEED_MIN = 2.5;
const SHOT_SPEED_MAX = 18.0;

// ghost overlay toggle
let ghostEnabled = true;

// ball material (snooker-ish tuning)
const BALL_PHYS = {
  restitution: 0.985,
  friction: 0.0,
  frictionStatic: 0.0,
  frictionAir: 0.010, // table drag (0.008..0.012 feels reasonable)
};

/* p5.js lifecycle */

function setup() {
  createCanvas(1200, 700);

  engine = Engine.create();
  world = engine.world;

  // top-down table: no gravity
  world.gravity.y = 0;

  // keep time normal and avoid bodies “sleeping”
  engine.timing.timeScale = 1.0;
  engine.enableSleeping = false;

  // slightly higher iterations = fewer weird overlaps
  engine.positionIterations = 8;
  engine.velocityIterations = 6;

  // table geometry based on canvas
  table = computeTableGeometry(width, height);

  buildCushions();
  buildPockets();

  // Make sure Space/keys go to the canvas (VSCode Live Server usually needs this)
  const c = document.querySelector("canvas");
  if (c) {
    c.tabIndex = 1;
    c.focus();
  }

  // prevent browser scroll when pressing Space / arrows
  window.addEventListener(
    "keydown",
    (e) => {
      const keysToBlock = ["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];
      if (keysToBlock.includes(e.code)) e.preventDefault();
    },
    { passive: false }
  );

  setMode(1);
}

function draw() {
  background(15);

  Engine.update(engine, 1000 / 60);

  // tiny numerical drift fix (makes the table feel finished)
  snapStopTinyVelocities();

  drawTable();
  drawUI();

  updateBallTrails();
  checkPocketsAndAnimate();
  drawPotAnimations();

  drawBalls();
  drawImpactRings();

  if (gameState === GameState.PLACE_CUE_BALL) {
    drawCuePlacementHint();
  } else if (gameState === GameState.AIM) {
    drawCueAimGuide();
    if (ghostEnabled) drawGhostCueAndTargetPrediction();
  }

  // when everything stops, we can go back to aiming
  if (gameState === GameState.SHOT && allBallsNearlyStopped()) {
    gameState = GameState.AIM;
  }
}

/* Geometry (table sizes follow the brief) */

function computeTableGeometry(canvasW, canvasH) {
  const margin = 80;

  // tableWidth = tableLength / 2
  const maxLengthByWidth = canvasW - margin * 2;
  const maxLengthByHeight = (canvasH - margin * 2) * 2;
  const length = min(maxLengthByWidth, maxLengthByHeight);
  const widthT = length / 2;

  // centre the table
  const x = (canvasW - length) / 2;
  const y = (canvasH - widthT) / 2;

  // ballDiameter = tableWidth / 36
  const ballD = widthT / 36;

  // pocketDiameter = 1.5 * ballDiameter
  const pocketD = 1.5 * ballD;
  const pocketR = pocketD / 2;

  // baulk line & D (simple proportions)
  const baulkX = x + length * 0.25;
  const dRadius = widthT * 0.25;

  return { x, y, length, width: widthT, ballD, pocketR, baulkX, dRadius };
}

/*  Matter.js world: cushions + pockets */

function buildCushions() {
  // clear old cushions
  for (const b of cushionBodies) World.remove(world, b);
  cushionBodies = [];

  const t = table;
  const wallT = 26;

  // “mouth” space near pockets
  const gap = t.pocketR * 2.4;

  // cushion material is a bit “deader” than ball-on-ball
  const opts = {
    isStatic: true,
    restitution: 0.92,
    friction: 0.0,
  };

  const addRect = (cx, cy, w, h) => {
    const body = Bodies.rectangle(cx, cy, w, h, opts);
    cushionBodies.push(body);
    World.add(world, body);
  };

  // top cushions (split for middle pocket)
  addRect(t.x + t.length * 0.25, t.y - wallT / 2, t.length * 0.5 - gap, wallT);
  addRect(t.x + t.length * 0.75, t.y - wallT / 2, t.length * 0.5 - gap, wallT);

  // bottom cushions
  addRect(t.x + t.length * 0.25, t.y + t.width + wallT / 2, t.length * 0.5 - gap, wallT);
  addRect(t.x + t.length * 0.75, t.y + t.width + wallT / 2, t.length * 0.5 - gap, wallT);

  // left / right cushions
  addRect(t.x - wallT / 2, t.y + t.width * 0.5, wallT, t.width - gap);
  addRect(t.x + t.length + wallT / 2, t.y + t.width * 0.5, wallT, t.width - gap);
}

function buildPockets() {
  pockets = [];
  const t = table;

  // slight inset so pocket circles sit nicely visually
  const inset = t.pocketR * 0.25;

  pockets.push(makePocket(t.x + inset, t.y + inset));
  pockets.push(makePocket(t.x + t.length / 2, t.y + inset));
  pockets.push(makePocket(t.x + t.length - inset, t.y + inset));

  pockets.push(makePocket(t.x + inset, t.y + t.width - inset));
  pockets.push(makePocket(t.x + t.length / 2, t.y + t.width - inset));
  pockets.push(makePocket(t.x + t.length - inset, t.y + t.width - inset));
}

function makePocket(x, y) {
  return { x, y, r: table.pocketR, pulse: 0 };
}

/* Ball class + access helpers*/

class Ball {
  constructor(x, y, label, rgb) {
    this.label = label;
    this.rgb = rgb;
    this.r = table.ballD / 2;

    // trail buffer (for the required trail animation)
    this.trail = [];

    this.body = Bodies.circle(x, y, this.r, BALL_PHYS);
    this.body.label = label;

    World.add(world, this.body);
  }

  pos() {
    return this.body.position;
  }

  speed() {
    return this.body.speed;
  }
}

function cueBall() {
  return balls.find((b) => b.label === "cue") || null;
}

/* Modes (1 / 2 / 3) */

function setMode(newMode) {
  mode = newMode;

  resetWorldBalls();

  if (mode === 1) buildMode1Standard();
  if (mode === 2) buildMode2RandomReds();
  if (mode === 3) buildMode3Practice();

  // cue ball gets placed by user interaction
  gameState = GameState.PLACE_CUE_BALL;

  // clear FX / input state
  potAnimations = [];
  lastStrikeFX = [];
  isCueDragging = false;
  dragPullPx = 0;

  // reset aim smoothing
  aimAngle = 0;
  aimAngleSmoothed = 0;
}

function resetWorldBalls() {
  for (const b of balls) World.remove(world, b.body);
  balls = [];
}

function buildMode1Standard() {
  const t = table;
  const cy = t.y + t.width / 2;

  // colours
  balls.push(new Ball(t.x + t.length / 2, cy, "blue", [70, 120, 220]));
  balls.push(new Ball(t.baulkX, cy, "brown", [140, 85, 40]));
  balls.push(new Ball(t.baulkX, cy + t.dRadius, "yellow", [220, 200, 60]));
  balls.push(new Ball(t.baulkX, cy - t.dRadius, "green", [60, 170, 90]));
  balls.push(new Ball(t.x + t.length * 0.72, cy, "pink", [230, 120, 160]));
  balls.push(new Ball(t.x + t.length - t.ballD * 2.0, cy, "black", [20, 20, 25]));

  // reds triangle (nested loops)
  const red = [200, 50, 50];
  const spacing = t.ballD * 1.05;
  const apexX = t.x + t.length * 0.78;

  let count = 0;
  for (let row = 0; row < 5; row++) {
    for (let col = 0; col <= row; col++) {
      const rx = apexX + row * spacing;
      const ry = cy + (col - row / 2) * spacing;
      balls.push(new Ball(rx, ry, `red_${count}`, red));
      count++;
    }
  }
}

function buildMode2RandomReds() {
  const t = table;
  const cy = t.y + t.width / 2;

  // keep some colours so it doesn’t feel empty
  balls.push(new Ball(t.x + t.length / 2, cy, "blue", [70, 120, 220]));
  balls.push(new Ball(t.x + t.length - t.ballD * 2.0, cy, "black", [20, 20, 25]));
  balls.push(new Ball(t.baulkX, cy, "brown", [140, 85, 40]));

  const red = [200, 50, 50];

  // pick a few cluster centres
  const centers = [];
  for (let i = 0; i < 3; i++) {
    centers.push({
      x: random(t.x + t.length * 0.55, t.x + t.length * 0.85),
      y: random(t.y + t.width * 0.2, t.y + t.width * 0.8),
    });
  }

  // place 15 reds using random polar offsets around the centers
  let placed = 0;
  let tries = 0;

  while (placed < 15 && tries < 900) {
    tries++;

    const c = random(centers);
    const a = random(TWO_PI);
    const rad = random(0, t.ballD * 4.2);

    const rx = c.x + cos(a) * rad;
    const ry = c.y + sin(a) * rad;

    if (!isInsideTableSafe(rx, ry)) continue;
    if (wouldOverlap(rx, ry, t.ballD / 2)) continue;

    balls.push(new Ball(rx, ry, `red_${placed}`, red));
    placed++;
  }
}

function buildMode3Practice() {
  // practice layout: colours on spots + “T” of reds toward black
  const t = table;
  const cy = t.y + t.width / 2;

  balls.push(new Ball(t.x + t.length / 2, cy, "blue", [70, 120, 220]));
  balls.push(new Ball(t.baulkX, cy, "brown", [140, 85, 40]));
  balls.push(new Ball(t.baulkX, cy + t.dRadius, "yellow", [220, 200, 60]));
  balls.push(new Ball(t.baulkX, cy - t.dRadius, "green", [60, 170, 90]));
  balls.push(new Ball(t.x + t.length * 0.72, cy, "pink", [230, 120, 160]));

  const blackX = t.x + t.length - t.ballD * 2.0;
  balls.push(new Ball(blackX, cy, "black", [20, 20, 25]));

  const red = [200, 50, 50];
  const spacing = t.ballD * 1.05;

  const crossX = blackX - spacing * 6;
  const crossY = cy;

  // vertical stem (9 reds)
  let idx = 0;
  for (let i = -4; i <= 4; i++) {
    balls.push(new Ball(crossX, crossY + i * spacing, `red_v_${idx++}`, red));
  }

  // horizontal arm (5 reds to the right)
  for (let i = 1; i <= 5; i++) {
    balls.push(new Ball(crossX + i * spacing, crossY, `red_h_${i}`, red));
  }
}

/* Drawing (table, balls, UI) */

function drawTable() {
  const t = table;

  // wood border
  noStroke();
  fill(95, 55, 30);
  rect(t.x - 35, t.y - 35, t.length + 70, t.width + 70, 18);

  // felt
  fill(25, 115, 75);
  rect(t.x, t.y, t.length, t.width, 14);

  // baulk line
  stroke(235);
  strokeWeight(2);
  line(t.baulkX, t.y, t.baulkX, t.y + t.width);

  // D arc (IMPORTANT: left half = baulk side)
  noFill();
  arc(
    t.baulkX,
    t.y + t.width / 2,
    t.dRadius * 2,
    t.dRadius * 2,
    HALF_PI,
    3 * HALF_PI
  );

  // pockets
  noStroke();
  fill(10);
  for (const pk of pockets) circle(pk.x, pk.y, pk.r * 2.2);

  // pocket pulse
  for (const pk of pockets) {
    if (pk.pulse > 0) {
      pk.pulse = max(0, pk.pulse - 0.04);
      noFill();
      stroke(255, 170);
      strokeWeight(2);
      circle(pk.x, pk.y, pk.r * 2.2 + (1 - pk.pulse) * 20);
    }
  }
}

function drawBalls() {
  // trails first so balls stay crisp on top
  for (const b of balls) drawTrailForBall(b);

  for (const b of balls) {
    const p = b.pos();
    noStroke();
    fill(b.rgb[0], b.rgb[1], b.rgb[2]);
    circle(p.x, p.y, b.r * 2);
  }
}

function drawUI() {
  fill(235);
  noStroke();
  textAlign(LEFT, TOP);
  textSize(14);

  const activePower = isCueDragging ? pullToPower(dragPullPx) : shotPower;

  const help =
    `Mode ${mode} | State: ${gameState} | Power: ${activePower.toFixed(4)} | Ghost: ${ghostEnabled ? "ON" : "OFF"}\n` +
    `Shift = fine aim. Drag near cue ball to set power. Space shoots.`;

  text(help, 16, 16);
}

/* Required animations (trail, impact, pocket)*/

function updateBallTrails() {
  for (const b of balls) {
    if (b.speed() > 0.12) {
      const p = b.pos();
      b.trail.push({ x: p.x, y: p.y, life: 1.0 });
      if (b.trail.length > 22) b.trail.shift();
    }

    for (const pt of b.trail) pt.life *= 0.92;
  }
}

function drawTrailForBall(ball) {
  noStroke();
  for (const pt of ball.trail) {
    fill(255, 140 * pt.life);
    circle(pt.x, pt.y, 4);
  }
}

function addImpactRings(x, y) {
  lastStrikeFX.push({ x, y, t: 0, maxT: 18 });
}

function drawImpactRings() {
  for (const fx of lastStrikeFX) {
    fx.t++;
    const prog = fx.t / fx.maxT;

    noFill();
    stroke(255, 255 * (1 - prog));
    strokeWeight(2);
    circle(fx.x, fx.y, (8 + prog * 40) * 2);
  }
  lastStrikeFX = lastStrikeFX.filter((fx) => fx.t < fx.maxT);
}

function checkPocketsAndAnimate() {
  // loop backwards since we remove balls
  for (let i = balls.length - 1; i >= 0; i--) {
    const b = balls[i];
    const p = b.pos();

    const pocketHit = pockets.find((pk) => dist(p.x, p.y, pk.x, pk.y) < pk.r);
    if (!pocketHit) continue;

    pocketHit.pulse = 1;
    World.remove(world, b.body);

    potAnimations.push({
      x: p.x,
      y: p.y,
      pocketX: pocketHit.x,
      pocketY: pocketHit.y,
      r: b.r,
      rgb: b.rgb,
      t: 0,
      maxT: 22,
      label: b.label,
    });

    balls.splice(i, 1);

    // if cue ball gets potted, force re-place
    if (b.label === "cue") {
      gameState = GameState.PLACE_CUE_BALL;
      isCueDragging = false;
      dragPullPx = 0;
    }
  }
}

function drawPotAnimations() {
  for (const a of potAnimations) {
    a.t++;
    const prog = a.t / a.maxT;

    const x = lerp(a.x, a.pocketX, prog);
    const y = lerp(a.y, a.pocketY, prog);
    const r = lerp(a.r, 0, prog);

    noStroke();
    fill(a.rgb[0], a.rgb[1], a.rgb[2], 255 * (1 - prog));
    circle(x, y, r * 2);
  }
  potAnimations = potAnimations.filter((a) => a.t < a.maxT);
}

/* Cue ball placement + aiming + cue stick*/

function drawCuePlacementHint() {
  const ok = isInsideDZone(mouseX, mouseY) && !wouldOverlap(mouseX, mouseY, table.ballD / 2);

  noFill();
  stroke(ok ? color(110, 255, 170) : color(255, 120, 120));
  strokeWeight(2);
  circle(mouseX, mouseY, table.ballD);

  fill(235);
  noStroke();
  text("Click to place the cue ball inside the D zone.", 16, 60);
}

function drawCueAimGuide() {
  const cb = cueBall();
  if (!cb) return;

  const p = cb.pos();

  // aiming: mouse sets angle, smoothing makes it feel nicer
  if (!isCueDragging) {
    const raw = atan2(mouseY - p.y, mouseX - p.x);
    const k = keyIsDown(SHIFT) ? 0.08 : 0.20;
    aimAngleSmoothed = lerpAngle(aimAngleSmoothed, raw, k);
    aimAngle = aimAngleSmoothed;
  } else {
    // during drag, keep aim locked so power changes don’t move the line
    aimAngle = dragAimAngle;
  }

  const cueLen = 170;
  const tipDist = table.ballD * 0.9;
  const pull = isCueDragging ? dragPullPx : 0;

  const tipX = p.x - cos(aimAngle) * (tipDist + pull);
  const tipY = p.y - sin(aimAngle) * (tipDist + pull);
  const backX = p.x - cos(aimAngle) * (cueLen + pull);
  const backY = p.y - sin(aimAngle) * (cueLen + pull);

  // cue stick
  stroke(245);
  strokeWeight(5);
  line(backX, backY, tipX, tipY);

  // small forward guide line
  strokeWeight(2);
  line(p.x, p.y, p.x + cos(aimAngle) * 70, p.y + sin(aimAngle) * 70);

  // show live power while dragging
  if (isCueDragging) {
    const power = pullToPower(dragPullPx);
    noStroke();
    fill(255, 220);
    textAlign(CENTER, CENTER);
    text(power.toFixed(3), p.x, p.y - 26);
  }
}

/* Input handlers*/

function keyPressed() {
  if (key === "1") setMode(1);
  if (key === "2") setMode(2);
  if (key === "3") setMode(3);

  if (key === "r" || key === "R") setMode(mode);
  if (key === "g" || key === "G") ghostEnabled = !ghostEnabled;

  if (keyCode === UP_ARROW) shotPower = clamp(shotPower + 0.002, POWER_MIN, POWER_MAX);
  if (keyCode === DOWN_ARROW) shotPower = clamp(shotPower - 0.002, POWER_MIN, POWER_MAX);

  // Space shoots (keyboard power only if we are not currently dragging)
  if (keyCode === 32 && gameState === GameState.AIM && !isCueDragging) {
    strikeCueBallWith(shotPower, aimAngle);
  }
}

function mousePressed() {
  // 1) place cue ball (only inside D + no overlap)
  if (gameState === GameState.PLACE_CUE_BALL) {
    const valid =
      isInsideDZone(mouseX, mouseY) && !wouldOverlap(mouseX, mouseY, table.ballD / 2);

    if (!valid) return;

    balls.push(new Ball(mouseX, mouseY, "cue", [245, 245, 245]));
    gameState = GameState.AIM;
    return;
  }

  // 2) aim mode: start drag if user clicks near cue ball
  if (gameState !== GameState.AIM) return;

  const cb = cueBall();
  if (!cb) return;

  const p = cb.pos();
  const near = dist(mouseX, mouseY, p.x, p.y) < table.ballD * 1.2;
  if (!near) return;

  isCueDragging = true;
  dragAimAngle = aimAngle;
  dragPullPx = 0;
}

function mouseDragged() {
  if (!isCueDragging || gameState !== GameState.AIM) return;

  const cb = cueBall();
  if (!cb) return;

  const p = cb.pos();

  // aim unit axis
  const ax = cos(dragAimAngle);
  const ay = sin(dragAimAngle);

  // vector from ball -> mouse
  const vx = mouseX - p.x;
  const vy = mouseY - p.y;

  // projection onto aim axis (negative means “behind” the ball)
  const proj = vx * ax + vy * ay;

  // pull amount: how far behind ball we dragged
  dragPullPx = clamp(-proj, 0, DRAG_MAX_PX);
}

function mouseReleased() {
  if (!isCueDragging) return;

  isCueDragging = false;

  const power = pullToPower(dragPullPx);

  // ignore tiny accidental drags
  if (dragPullPx > 6 && gameState === GameState.AIM) {
    strikeCueBallWith(power, dragAimAngle);
  }

  dragPullPx = 0;
}

/* 10) Shot logic (impulse-like)*/

function strikeCueBallWith(power, angle) {
  const cb = cueBall();
  if (!cb) return;

  // wake everything (safe even though sleeping disabled)
  for (const b of balls) Sleeping.set(b.body, false);

  const s = powerToSpeed(power);
  const vx = cos(angle) * s;
  const vy = sin(angle) * s;

  // “impulse-like” start: set velocity directly (feels controllable)
  Body.setVelocity(cb.body, { x: vx, y: vy });
  Body.setAngularVelocity(cb.body, 0);

  const p = cb.pos();
  addImpactRings(p.x, p.y);

  gameState = GameState.SHOT;
}

/* Utility helpers*/

function pullToPower(pullPx) {
  const t = constrain(pullPx / DRAG_MAX_PX, 0, 1);
  const eased = t * t; // better control for small pulls
  return POWER_MIN + eased * (POWER_MAX - POWER_MIN);
}

function powerToSpeed(p) {
  const t = constrain((p - POWER_MIN) / (POWER_MAX - POWER_MIN), 0, 1);
  const eased = t * t;
  return lerp(SHOT_SPEED_MIN, SHOT_SPEED_MAX, eased);
}

function snapStopTinyVelocities() {
  // helps with “forever drifting” when values get super small
  for (const b of balls) {
    const v = b.body.velocity;
    const sp = Math.hypot(v.x, v.y);
    if (sp < 0.03) {
      Body.setVelocity(b.body, { x: 0, y: 0 });
      Body.setAngularVelocity(b.body, 0);
    }
  }
}

function clamp(v, lo, hi) {
  return max(lo, min(hi, v));
}

function allBallsNearlyStopped() {
  for (const b of balls) {
    if (b.speed() > 0.08) return false;
  }
  return true;
}

/*
  D ZONE RULE (this was the tricky part):
  - D is centred on the baulk line.
  - legal placements are inside the semicircle AND on the baulk side (left of the line).
  - also keep the ball fully on the felt: centre must be >= radius away from edges.
*/
function isInsideDZone(x, y) {
  const t = table;
  const r = t.ballD / 2;

  // keep centre away from edges
  if (x < t.x + r || x > t.x + t.length - r) return false;
  if (y < t.y + r || y > t.y + t.width - r) return false;

  const cx = t.baulkX;
  const cy = t.y + t.width / 2;

  // must be on baulk side (left)
  if (x > cx) return false;

  // inside radius
  return dist(x, y, cx, cy) <= t.dRadius;
}

function isInsideTableSafe(x, y) {
  const t = table;
  const pad = t.ballD * 1.2;
  return (
    x > t.x + pad &&
    x < t.x + t.length - pad &&
    y > t.y + pad &&
    y < t.y + t.width - pad
  );
}

function wouldOverlap(x, y, r) {
  for (const b of balls) {
    const p = b.pos();
    const minDist = (b.r + r) * 1.05;
    if (dist(x, y, p.x, p.y) < minDist) return true;
  }
  return false;
}

function lerpAngle(a, b, t) {
  // shortest angle interpolation
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  return a + diff * t;
}

/* Novel extension: ghost cue path + target direction*/


function drawGhostCueAndTargetPrediction() {
  const cb = cueBall();
  if (!cb) return;

  const start = cb.pos();
  const dir = unitVec(cos(aimAngle), sin(aimAngle));

  // distance until we leave the felt rectangle
  const tRect = rayRectExitDist(
    start,
    dir,
    table.x,
    table.y,
    table.x + table.length,
    table.y + table.width
  );
  if (!isFinite(tRect) || tRect <= 0) return;

  const R = table.ballD / 2;
  const hitRadius = 2 * R; // cue centre to target centre when balls touch

  let bestT = tRect;
  let hitBall = null;

  // find earliest ball intersection along the ray
  for (const b of balls) {
    if (b.label === "cue") continue;

    const c = b.pos();
    const tBall = rayCircleHitDist(start, dir, c, hitRadius);
    if (tBall !== null && tBall > 0 && tBall < bestT) {
      bestT = tBall;
      hitBall = b;
    }
  }

  // 1) cue dotted path up to first hit/boundary
  drawDottedSegment(start, dir, bestT, 22, 5, 75);

  // endpoint marker
  noFill();
  stroke(255, 170);
  strokeWeight(2);
  circle(start.x + dir.x * bestT, start.y + dir.y * bestT, 12);

  // 2) if we hit a ball, predict target direction (collision normal)
  if (hitBall) {
    const targetC = hitBall.pos();
    const cueHit = { x: start.x + dir.x * bestT, y: start.y + dir.y * bestT };

    // direction from contact to target centre (approx target travel dir)
    const n = unitVec(targetC.x - cueHit.x, targetC.y - cueHit.y);

    // scale predicted length with power + “head-on-ness”
    const previewPower = isCueDragging ? pullToPower(dragPullPx) : shotPower;
    const cueSpeed = powerToSpeed(previewPower);

    const intoNormal = max(0, cueSpeed * (dir.x * n.x + dir.y * n.y));
    const predLen = constrain(map(intoNormal, 0, SHOT_SPEED_MAX, 35, 260), 35, 260);

    drawDottedRayFromPoint(targetC, n, predLen, 18, 5, 115);

    // subtle target highlight
    noFill();
    stroke(255, 120);
    strokeWeight(2);
    circle(targetC.x, targetC.y, table.ballD * 1.05);
  }
}

function drawDottedSegment(start, dir, distMax, step, dotSize, alpha) {
  noFill();
  stroke(255, alpha);
  strokeWeight(2);

  for (let t = 18; t < distMax; t += step) {
    circle(start.x + dir.x * t, start.y + dir.y * t, dotSize);
  }
}

function drawDottedRayFromPoint(origin, dir, length, step, dotSize, alpha) {
  noFill();
  stroke(255, alpha);
  strokeWeight(2);

  for (let t = 10; t < length; t += step) {
    circle(origin.x + dir.x * t, origin.y + dir.y * t, dotSize);
  }
}

function unitVec(x, y) {
  const m = Math.hypot(x, y);
  if (m < 1e-9) return { x: 1, y: 0 };
  return { x: x / m, y: y / m };
}

// analytic ray exit distance for an axis-aligned rectangle
function rayRectExitDist(p, d, xMin, yMin, xMax, yMax) {
  const ts = [];

  if (Math.abs(d.x) > 1e-9) {
    const t1 = (xMin - p.x) / d.x;
    const y1 = p.y + d.y * t1;
    if (t1 > 0 && y1 >= yMin && y1 <= yMax) ts.push(t1);

    const t2 = (xMax - p.x) / d.x;
    const y2 = p.y + d.y * t2;
    if (t2 > 0 && y2 >= yMin && y2 <= yMax) ts.push(t2);
  }

  if (Math.abs(d.y) > 1e-9) {
    const t3 = (yMin - p.y) / d.y;
    const x3 = p.x + d.x * t3;
    if (t3 > 0 && x3 >= xMin && x3 <= xMax) ts.push(t3);

    const t4 = (yMax - p.y) / d.y;
    const x4 = p.x + d.x * t4;
    if (t4 > 0 && x4 >= xMin && x4 <= xMax) ts.push(t4);
  }

  if (ts.length === 0) return Infinity;
  return Math.min(...ts);
}

// analytic ray-circle intersection (returns earliest t >= 0 or null)
function rayCircleHitDist(p, d, c, R) {
  const mx = p.x - c.x;
  const my = p.y - c.y;

  // since d is unit, quadratic simplifies nicely
  const b = mx * d.x + my * d.y;
  const cTerm = mx * mx + my * my - R * R;
  const disc = b * b - cTerm;

  if (disc < 0) return null;

  const s = Math.sqrt(disc);
  const t1 = -b - s;
  const t2 = -b + s;

  if (t1 >= 0) return t1;
  if (t2 >= 0) return t2;
  return null;
}
