/**
 * Unit tests for src/human/ (deterministic human-behaviour engine).
 *
 * No browser and no real sleeping: a stub page records every dispatched event and an instant `sleep`
 * makes the suites fast. What must hold:
 *
 * - determinism: two instances with the same seed and the same calls plan identical paths, delays and
 *   scroll deltas; a different seed produces a different profile;
 * - stream isolation: a read pause between two moves never changes either path;
 * - typing bounds: every per-character delay is inside [45, 160] ms and the total is bounded;
 * - scroll shape: wheel deltas decay geometrically and sum to the requested distance;
 * - planning guarantees: the path ends exactly on the target, never starts on it, and the step count
 *   respects the min/max bounds;
 * - secrets: typed text is not recorded unless explicitly enabled.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_HUMAN,
  HumanError,
  MAX_CHAR_DELAY_MS,
  MIN_CHAR_DELAY_MS,
  createHuman,
  createPrng,
  createPrngSet,
  mulberry32,
  planBezierPath,
  planScroll,
} from '../../src/human/index.js';

/** Stub Playwright page: records every dispatched event, no browser involved. */
function mockPage() {
  const calls = { events: [], moves: [], downs: [], ups: [], wheels: [], typed: [], pressed: [], locators: [] };
  const boxes = new Map();
  const page = {
    mouse: {
      async move(x, y) {
        calls.moves.push({ x, y });
        calls.events.push({ type: 'move', x, y });
      },
      async down(options) {
        calls.downs.push(options ?? {});
        calls.events.push({ type: 'down', ...(options ?? {}) });
      },
      async up(options) {
        calls.ups.push(options ?? {});
        calls.events.push({ type: 'up', ...(options ?? {}) });
      },
      async wheel(deltaX, deltaY) {
        calls.wheels.push({ deltaX, deltaY });
        calls.events.push({ type: 'wheel', deltaX, deltaY });
      },
    },
    keyboard: {
      async type(text) {
        calls.typed.push(text);
        calls.events.push({ type: 'type', text });
      },
      async press(key) {
        calls.pressed.push(key);
        calls.events.push({ type: 'press', key });
      },
    },
    locator(selector) {
      calls.locators.push(selector);
      const locator = {
        first() {
          return locator;
        },
        async boundingBox() {
          return boxes.get(selector) ?? null;
        },
        async focus() {
          calls.events.push({ type: 'focus', selector });
        },
        async fill(value) {
          calls.events.push({ type: 'fill', selector, value });
        },
      };
      return locator;
    },
  };
  return { page, calls, boxes };
}

/** An instant sleep that records what was asked for. */
function instantSleep() {
  const slept = [];
  const sleep = async (ms) => {
    slept.push(ms);
  };
  sleep.slept = slept;
  return sleep;
}

function newHuman(seed, extra = {}) {
  const mock = mockPage();
  const sleep = instantSleep();
  const human = createHuman({ seed, page: mock.page, sleep, ...extra });
  return { human, mock, boxes: mock.boxes, calls: mock.calls, sleep };
}

/** Run the same script twice; collect everything the acceptance criteria compare. */
async function runScript(seed) {
  const { human, mock } = newHuman(seed);
  const first = await human.moveMouse({ x: 120, y: 64 });
  const click = await human.clickHuman({ x: 400, y: 300 });
  const typed = await human.type('Ada Lovelace, 1815');
  // No explicit distance/inertia: the scroll shape itself is drawn from the seed's scroll stream.
  const scrolled = await human.scroll();
  await human.readPause([50, 60]);
  await human.randomDelay(1, 2);
  const mouseActions = human.actionsOf('mouse');
  const typeAction = human.actionsOf('type')[0];
  return {
    paths: mouseActions.map((action) => action.path.map((point) => [point.x, point.y])),
    dispatchedMoves: mock.calls.moves.map((move) => [move.x, move.y]),
    firstPath: first.path,
    click: { x: click.x, y: click.y, button: click.button },
    delays: typeAction.delays,
    wordPauses: typeAction.wordPauses.map((entry) => entry.ms),
    deltas: scrolled.deltas,
    totalMs: typed.totalMs,
  };
}

// -------------------------------------------------------------------------------------------------
// determinism
// -------------------------------------------------------------------------------------------------

test('determinism: same seed + same calls => identical paths, delays and deltas', async () => {
  const first = await runScript('session-seed-alpha');
  const second = await runScript('session-seed-alpha');
  assert.deepEqual(second, first);
  assert.ok(first.paths.length >= 2, 'two pointer actions were recorded');
  assert.ok(first.delays.length > 0 && first.deltas.length > 0);
});

test('determinism: a different seed produces a different behaviour profile', async () => {
  const alpha = await runScript('session-seed-alpha');
  const beta = await runScript('session-seed-beta');
  assert.notEqual(JSON.stringify(beta), JSON.stringify(alpha));
  assert.notDeepEqual(beta.paths, alpha.paths);
  assert.notDeepEqual(beta.delays, alpha.delays);
  assert.notDeepEqual(beta.deltas, alpha.deltas);
});

test('determinism: stream isolation — a read pause never shifts a mouse path', async () => {
  async function twoMoves(seed, withPause) {
    const human = createHuman({ seed, sleep: async () => {} });
    const first = await human.moveMouse({ x: 40, y: 30 });
    if (withPause) await human.readPause([10, 20]);
    const second = await human.moveMouse({ x: 640, y: 420 });
    return { first: first.path, second: second.path };
  }
  assert.deepEqual(await twoMoves('isolated', true), await twoMoves('isolated', false));
});

test('determinism: numeric and string seeds name the same stream', async () => {
  const numeric = await runScript(42);
  const textual = await runScript('42');
  assert.deepEqual(textual, numeric);
});

// -------------------------------------------------------------------------------------------------
// typing
// -------------------------------------------------------------------------------------------------

test('type(): every delay is inside [45,160] ms and the total is bounded', async () => {
  const { human } = newHuman('typing-bounds');
  const text = 'The quick brown fox jumps over the lazy dog, 3 times!';
  const result = await human.type(text);

  assert.equal(result.delays.length, text.length);
  for (const delay of result.delays) {
    assert.ok(Number.isInteger(delay), `delay must be an integer (got ${delay})`);
    assert.ok(delay >= MIN_CHAR_DELAY_MS, `delay ${delay} below the human floor`);
    assert.ok(delay <= MAX_CHAR_DELAY_MS, `delay ${delay} above the human ceiling`);
  }

  const pauseTotal = result.wordPauses.reduce((sum, entry) => sum + entry.ms, 0);
  const delayTotal = result.delays.reduce((sum, delay) => sum + delay, 0);
  assert.equal(result.totalMs, delayTotal + pauseTotal);

  const lowerBound = text.length * MIN_CHAR_DELAY_MS;
  const upperBound =
    text.length * MAX_CHAR_DELAY_MS + result.wordPauses.length * DEFAULT_HUMAN.typing.wordPauseMaxMs;
  assert.ok(result.totalMs >= lowerBound, `total ${result.totalMs} < ${lowerBound}`);
  assert.ok(result.totalMs <= upperBound, `total ${result.totalMs} > ${upperBound}`);
  // A word-boundary pause always follows one of the boundary characters.
  for (const pause of result.wordPauses) {
    assert.ok(' \t,.;:!?-/)>'.includes(text[pause.index]) || text[pause.index] === '\n');
    assert.ok(pause.ms >= 0);
  }
});

test('type(): per-call delay overrides are honoured and validated', async () => {
  const { human } = newHuman('typing-override');
  const slow = await human.type('slow', { minDelayMs: 120, maxDelayMs: 150 });
  assert.ok(slow.delays.every((delay) => delay >= 120 && delay <= 150));

  await assert.rejects(
    human.type('too fast', { minDelayMs: 10 }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID',
  );
  await assert.rejects(
    human.type('too slow', { minDelayMs: 100, maxDelayMs: 400 }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID',
  );
});

test('type(): dispatches one keyboard event per character with newline/tab as key presses', async () => {
  const { human, mock } = newHuman('typing-dispatch');
  const result = await human.type('ab\ncd');
  assert.deepEqual(mock.calls.typed, ['a', 'b', 'c', 'd']);
  assert.deepEqual(mock.calls.pressed, ['Enter']);
  assert.equal(result.delays.length, 5);
});

test('type(): typed text is never recorded unless recordText is enabled', async () => {
  const quiet = newHuman('typing-secret');
  const result = await quiet.human.type('hunter2');
  assert.equal('text' in result, false);
  assert.equal('text' in quiet.human.actionsOf('type')[0], false);

  const loud = newHuman('typing-secret', { recordText: true });
  const recorded = await loud.human.type('visible', { selector: null });
  assert.equal(recorded.text, 'visible');
  assert.equal(loud.human.actionsOf('type')[0].text, 'visible');

  // A per-call opt-out must win even when the instance opted in.
  await loud.human.type('private', { recordText: false });
  assert.equal('text' in loud.human.actionsOf('type').at(-1), false);
});

test('type(): a selector is clicked with the human click path before typing', async () => {
  const { human, mock, boxes } = newHuman('typing-selector');
  boxes.set('#email', { x: 100, y: 200, width: 300, height: 40 });
  await human.type('me@example.com', { selector: '#email', focus: 'click' });

  assert.ok(mock.calls.locators.includes('#email'));
  const kinds = mock.calls.events.map((event) => event.type);
  assert.ok(kinds.indexOf('down') < kinds.indexOf('type'), 'the field is clicked before typing starts');
  assert.ok(mock.calls.moves.length > 0, 'the click moved the pointer first');
  assert.equal(mock.calls.typed.length, 'me@example.com'.length);
});

test('type(): clear empties the field through the locator', async () => {
  const { human, mock, boxes } = newHuman('typing-clear');
  boxes.set('#name', { x: 10, y: 10, width: 120, height: 24 });
  await human.type('Ada', { selector: '#name', clear: true, focus: 'none' });
  const fills = mock.calls.events.filter((event) => event.type === 'fill');
  assert.deepEqual(fills, [{ type: 'fill', selector: '#name', value: '' }]);
});

test('type(): clear without a selector is rejected', async () => {
  const { human } = newHuman('typing-clear-invalid');
  await assert.rejects(
    human.type('x', { clear: true }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_TARGET_INVALID',
  );
});

test('type(): absurdly long input is rejected before it can lock the daemon', async () => {
  const { human } = newHuman('typing-long');
  await assert.rejects(
    human.type('a'.repeat(20001)),
    (err) => err instanceof HumanError && err.code === 'HUMAN_TEXT_TOO_LONG',
  );
});

// -------------------------------------------------------------------------------------------------
// mouse + bezier
// -------------------------------------------------------------------------------------------------

test('moveMouse(): dispatches the planned path in order and lands exactly on the target', async () => {
  const { human, mock } = newHuman('mouse-dispatch');
  const result = await human.moveMouse({ x: 321.5, y: 654.25 });
  assert.equal(mock.calls.moves.length, result.path.length);
  const last = mock.calls.moves.at(-1);
  assert.deepEqual(last, { x: 321.5, y: 654.25 });
  assert.deepEqual(human.position(), { x: 321.5, y: 654.25 });
  // No zero-length hop at the starting position.
  assert.notDeepEqual(result.path[0], { x: 0, y: 0 });
  assert.ok(result.durationMs > 0);
});

test('bezier: path ends exactly on the target, never starts on it, and advances monotonically', () => {
  const prng = createPrng('bezier-seed', 'mouse');
  const from = { x: 10, y: 20 };
  const to = { x: 410, y: 320 };
  const path = planBezierPath({ from, to, prng });

  assert.equal(path.steps, path.points.length);
  assert.ok(path.steps >= DEFAULT_HUMAN.mouse.minSteps && path.steps <= DEFAULT_HUMAN.mouse.maxSteps);
  assert.deepEqual(path.points.at(-1), { x: 410, y: 320 });
  assert.notDeepEqual(path.points[0], from);

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const chord = Math.hypot(dx, dy);
  let previousProgress = -Infinity;
  for (const point of path.points) {
    const progress = ((point.x - from.x) * dx + (point.y - from.y) * dy) / chord;
    assert.ok(progress >= previousProgress - 0.5, 'the curve must not double back along the chord');
    previousProgress = progress;
  }
  assert.ok(previousProgress >= chord - 0.5, 'the last point reaches the target projection');
});

test('bezier: zero distance yields a single exact hop; steps are clamped', () => {
  const prng = createPrng('bezier-clamp', 'mouse');
  const still = planBezierPath({ from: { x: 5, y: 5 }, to: { x: 5, y: 5 }, prng });
  assert.equal(still.points.length, 1);
  assert.deepEqual(still.points[0], { x: 5, y: 5 });

  const short = planBezierPath({ from: { x: 0, y: 0 }, to: { x: 3, y: 0 }, prng });
  assert.equal(short.steps, DEFAULT_HUMAN.mouse.minSteps);

  const long = planBezierPath({ from: { x: 0, y: 0 }, to: { x: 5000, y: 0 }, prng, maxSteps: 20 });
  assert.equal(long.steps, 20);
  assert.deepEqual(long.points.at(-1), { x: 5000, y: 0 });
});

test('clickHuman(): pre-move, pause, then a single press/release at the target', async () => {
  const { human, mock } = newHuman('click-flow');
  const result = await human.clickHuman({ x: 250, y: 180 });

  const kinds = mock.calls.events.map((event) => event.type);
  assert.ok(kinds.filter((kind) => kind === 'move').length > 1);
  assert.equal(kinds.filter((kind) => kind === 'down').length, 1);
  assert.equal(kinds.filter((kind) => kind === 'up').length, 1);
  assert.ok(kinds.lastIndexOf('move') < kinds.indexOf('down'));

  const clickAction = human.actionsOf('click')[0];
  assert.equal(clickAction.x, 250);
  assert.equal(clickAction.y, 180);
  assert.equal(clickAction.button, 'left');
  assert.equal(result.button, 'left');

  const pause = human.actionsOf('pause')[0];
  assert.ok(pause.ms >= DEFAULT_HUMAN.pause.clickPauseMinMs && pause.ms <= DEFAULT_HUMAN.pause.clickPauseMaxMs);
});

test('clickHuman(): a selector target is aimed inside the element box', async () => {
  const { human, boxes } = newHuman('click-selector');
  boxes.set('#submit', { x: 40, y: 60, width: 200, height: 40 });
  const result = await human.clickHuman('#submit');
  assert.ok(result.x > 40 && result.x < 240, `x ${result.x} inside the box`);
  assert.ok(result.y > 60 && result.y < 100, `y ${result.y} inside the box`);
});

test('clickHuman(): a missing or invisible target fails loudly', async () => {
  const { human } = newHuman('click-missing');
  await assert.rejects(
    human.clickHuman('#nope'),
    (err) => err instanceof HumanError && err.code === 'HUMAN_TARGET_NOT_VISIBLE',
  );
  await assert.rejects(
    human.clickHuman(null),
    (err) => err instanceof HumanError && err.code === 'HUMAN_TARGET_INVALID',
  );
  await assert.rejects(
    human.clickHuman(42),
    (err) => err instanceof HumanError && err.code === 'HUMAN_TARGET_INVALID',
  );
});

// -------------------------------------------------------------------------------------------------
// scroll
// -------------------------------------------------------------------------------------------------

test('scroll(): deltas decay geometrically, are strictly decreasing and sum to the distance', async () => {
  const { human, mock } = newHuman('scroll-shape');
  const result = await human.scroll({ distance: 900, inertia: 0.85 });

  assert.ok(result.deltas.length >= 3);
  for (let index = 1; index < result.deltas.length; index += 1) {
    assert.ok(result.deltas[index] < result.deltas[index - 1], `delta ${index} must be smaller than the previous`);
  }
  assert.equal(result.deltas.reduce((sum, delta) => sum + delta, 0), 900);
  assert.equal(mock.calls.wheels.length, result.deltas.length);
  assert.deepEqual(mock.calls.wheels.map((wheel) => wheel.deltaY), result.deltas);
  assert.ok(mock.calls.wheels.every((wheel) => wheel.deltaX === 0));
});

test('scroll(): upward scroll keeps the sign and decays toward zero', async () => {
  const { human } = newHuman('scroll-up');
  const result = await human.scroll({ distance: 600, direction: 'up', inertia: 0.8 });
  assert.ok(result.deltas.every((delta) => delta < 0));
  for (let index = 1; index < result.deltas.length; index += 1) {
    assert.ok(Math.abs(result.deltas[index]) < Math.abs(result.deltas[index - 1]));
  }
  assert.equal(result.deltas.reduce((sum, delta) => sum + delta, 0), -600);
});

test('scroll(): degenerate input is rejected', async () => {
  const { human } = newHuman('scroll-invalid');
  await assert.rejects(human.scroll({ distance: 0 }), (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID');
  await assert.rejects(
    human.scroll({ direction: 'sideways' }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID',
  );
  await assert.rejects(
    human.scroll({ inertia: 1.5 }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID',
  );
});

test('planScroll(): pure planning invariants', () => {
  assert.deepEqual(planScroll(0), []);
  assert.deepEqual(planScroll(1), [1]);
  assert.deepEqual(planScroll(-1), [-1]);
  const deltas = planScroll(2500, 0.9);
  assert.equal(deltas.reduce((sum, delta) => sum + delta, 0), 2500);
  for (let index = 1; index < deltas.length; index += 1) assert.ok(deltas[index] < deltas[index - 1]);
  assert.throws(() => planScroll(100, 1), (err) => err instanceof HumanError);
  assert.throws(() => planScroll(100, 0), (err) => err instanceof HumanError);
});

// -------------------------------------------------------------------------------------------------
// pauses, state, validation, error propagation
// -------------------------------------------------------------------------------------------------

test('readPause()/randomDelay(): bounded values, exact sleeps, recorded actions', async () => {
  const { human, sleep } = newHuman('pauses');
  const pause = await human.readPause([100, 140]);
  assert.ok(pause >= 100 && pause <= 140);
  assert.ok(sleep.slept.includes(pause));

  const longPause = await human.readPause(300, 320);
  assert.ok(longPause >= 300 && longPause <= 320);

  const delay = await human.randomDelay(5, 9);
  assert.ok(delay >= 5 && delay <= 9);
  assert.equal(human.actionsOf('read').length, 2);
  assert.equal(human.actionsOf('delay').length, 1);

  await assert.rejects(
    human.readPause([200, 100]),
    (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID',
  );
  await assert.rejects(human.randomDelay(10, 5), (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID');
});

test('state/history: bounded history, reset and attachPage', async () => {
  const { human, mock } = newHuman('history', { historyLimit: 3 });
  for (let index = 0; index < 6; index += 1) await human.moveMouse({ x: index * 10, y: index * 5 });
  assert.equal(human.lastActions.length, 3);
  assert.equal(human.state.actions, 3);
  assert.equal(human.state.attached, true);

  const detached = createHuman({ seed: 'history', historyLimit: 10, sleep: async () => {} });
  assert.equal(detached.state.attached, false);
  const planned = await detached.moveMouse({ x: 30, y: 40 });
  assert.ok(planned.path.length > 0, 'plan-only mode still plans a path');
  assert.equal(mock.calls.moves.filter((move) => move.y === 40).length, 0);

  detached.attachPage(mock.page);
  await detached.moveMouse({ x: 12, y: 34 });
  assert.ok(mock.calls.moves.some((move) => move.x === 12 && move.y === 34));
  assert.equal(detached.state.attached, true);

  detached.reset({ position: { x: 7, y: 8 }, clearActions: true });
  assert.deepEqual(detached.position(), { x: 7, y: 8 });
  assert.equal(detached.lastActions.length, 0);
});

test('validation: seed and option boundaries are enforced at construction', () => {
  assert.throws(
    () => createHuman({}),
    (err) => err instanceof HumanError && err.code === 'HUMAN_SEED_REQUIRED' && err.field === 'seed',
  );
  assert.throws(
    () => createHuman({ seed: '   ' }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID',
  );
  assert.throws(
    () => createHuman({ seed: 'x', typing: { minCharDelayMs: 20 } }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID',
  );
  assert.throws(
    () => createHuman({ seed: 'x', typing: { minCharDelayMs: 60, maxCharDelayMs: 300 } }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID',
  );
  assert.throws(
    () => createHuman({ seed: 'x', scroll: { inertiaMin: 0.95, inertiaMax: 1.2 } }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_INVALID',
  );
});

test('errors: a page without the required API fails loudly, Playwright errors propagate unchanged', async () => {
  const bare = createHuman({ seed: 'bare-page', page: {}, sleep: async () => {} });
  await assert.rejects(
    bare.moveMouse({ x: 1, y: 2 }),
    (err) => err instanceof HumanError && err.code === 'HUMAN_PAGE_UNSUPPORTED',
  );

  const crashed = {
    mouse: {
      async move() {
        throw new Error('Target closed');
      },
      async down() {},
      async up() {},
      async wheel() {},
    },
  };
  const human = createHuman({ seed: 'crashed-page', page: crashed, sleep: async () => {} });
  await assert.rejects(
    human.moveMouse({ x: 10, y: 10 }),
    (err) => err instanceof Error && err.message === 'Target closed' && !(err instanceof HumanError),
  );
});

// -------------------------------------------------------------------------------------------------
// PRNG
// -------------------------------------------------------------------------------------------------

test('prng: mulberry32 and createPrng are reproducible and bounded', () => {
  const a = mulberry32(12345);
  const b = mulberry32(12345);
  const c = mulberry32(54321);
  const left = Array.from({ length: 8 }, () => a());
  const right = Array.from({ length: 8 }, () => b());
  const other = Array.from({ length: 8 }, () => c());
  assert.deepEqual(right, left);
  assert.notDeepEqual(other, left);
  assert.ok(left.every((value) => value >= 0 && value < 1));

  const stream = createPrng('prng-seed', 'unit');
  const twin = createPrng('prng-seed', 'unit');
  assert.equal(stream.algorithm, 'mulberry32-v1');
  for (let index = 0; index < 20; index += 1) {
    assert.equal(twin.next(), stream.next());
  }
  for (let index = 0; index < 200; index += 1) {
    const integer = stream.int(45, 160);
    assert.ok(Number.isInteger(integer) && integer >= 45 && integer <= 160);
    const float = stream.float(-2, 2);
    assert.ok(float >= -2 && float < 2);
  }
  assert.equal(stream.bool(0), false);
  assert.equal(stream.bool(1), true);
  assert.ok(['a', 'b'].includes(stream.pick(['a', 'b'])));
  for (let index = 0; index < 100; index += 1) {
    const gaussian = stream.gauss(1, 0.5);
    assert.ok(gaussian >= 1 - 1.5 && gaussian <= 1 + 1.5);
  }
});

test('prng: createPrngSet derives independent labelled streams', () => {
  const first = createPrngSet('set-seed');
  const second = createPrngSet('set-seed');
  assert.deepEqual(
    ['mouse', 'click', 'typing', 'scroll', 'delay'].map((name) => first[name].next()),
    ['mouse', 'click', 'typing', 'scroll', 'delay'].map((name) => second[name].next()),
  );
  const mouse = Array.from({ length: 5 }, () => first.mouse.next());
  const typing = Array.from({ length: 5 }, () => first.typing.next());
  assert.notDeepEqual(typing, mouse);
});
