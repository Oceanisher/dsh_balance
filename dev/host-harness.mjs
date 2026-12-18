// Offline harness for the host half (index.js): the dshBalanceCost fold,
// its peak/off-peak calendar, pricing table and wire view. Not shipped.

import {
  name,
  inject,
  COST_PROJECTION_KEY,
  costProjectionDefinition as def,
  isPeakTime,
  apply,
} from '../index.js';

let failures = 0;
const assert = (ok, label) => {
  if (!ok) { failures += 1; console.error('FAIL:', label); } else { console.log('ok:', label); }
};
const equal = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  assert(a === e, label + (a === e ? '' : ' — expected ' + e + ', got ' + a));
};

// --- event helpers -------------------------------------------------------
/** Epoch milliseconds for a Beijing wall-clock time. */
const at = (y, month, day, hour, minute) => Date.UTC(y, month - 1, day, hour - 8, minute);
const usd = (input, output, read = 0, write = 0) => ({
  inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write,
});
const header = (model) => ({ type: 'request/header', seq: 1, time: 0, data: { header: { config: { model } } } });
const message = (turn, step, model, usage, time) => ({
  type: 'assistant/message', time,
  data: { turn, step, message: { role: 'assistant', source: model === null ? { kind: 'user' } : { kind: 'model', model } }, usage },
});
const attempt = (turn, step, usage, time) => ({
  type: 'assistant/attempt', time,
  data: { turn, step, stream: [{ type: 'chunk', chunk: { type: 'text-delta', text: 'x' } }, { type: 'chunk', chunk: { type: 'usage', usage } }, { type: 'chunk', chunk: { type: 'finish', reason: 'stop' } }] },
});
const retry = (turn, step) => ({ type: 'llm/retry-started', time: 0, data: { turn, step } });
const fold = (events, initial = def.init()) => events.reduce((state, event) => def.apply(state, event), initial);

const PEAK = at(2026, 11, 9, 10, 0); // Monday morning, a working day
const OFF = at(2026, 11, 7, 10, 0); // Saturday morning

// --- module surface & registration ---------------------------------------
assert(name === 'dsh-balance', 'plugin name');
equal(inject, ['sessionProjections'], 'inject declares only the sessionProjections service');
assert(def.key === COST_PROJECTION_KEY && def.key === 'dshBalanceCost', 'projection key');
assert(def.stateVersion === 1, 'stateVersion is 1');
assert(def.wire.summary === false, 'projection is excluded from session-list summaries');
const registered = [];
await apply({ sessionProjections: { register: async (definition) => { registered.push(definition); } } });
assert(registered.length === 1 && registered[0] === def, 'apply registers the cost projection definition');

const initial = def.init();
assert(initial.costUnits === '0' && initial.unpricedTokens === 0 && initial.last === null && initial.route === null, 'initial state');
const initialView = def.wire.view(initial);
equal(initialView, { costCny: '0.00000000', unpricedTokens: 0 }, 'initial view');
assert(def.wire.viewSchema.parse(initialView) === initialView, 'viewSchema accepts the initial view');
assert(def.stateSchema.parse(JSON.parse(JSON.stringify(initial))).view.costCny === '0.00000000', 'stateSchema accepts a JSON round-trip');
for (const bad of [null, 1, 'x', [], { ...initial, costUnits: -1 }, { ...initial, unpricedTokens: 1.5 },
  { ...initial, view: { costCny: '1.00000000', unpricedTokens: 0 } }, { ...initial, route: 7 }]) {
  let threw = false;
  try { def.stateSchema.parse(bad); } catch { threw = true; }
  assert(threw, 'stateSchema rejects malformed state ' + JSON.stringify(bad).slice(0, 70));
}

// --- peak calendar --------------------------------------------------------
assert(isPeakTime(PEAK), 'Monday 10:00 Beijing is peak');
assert(!isPeakTime(OFF), 'Saturday 10:00 Beijing is off-peak');
assert(isPeakTime(at(2026, 11, 9, 9, 0)), '09:00 is peak');
assert(!isPeakTime(at(2026, 11, 9, 8, 59)), '08:59 is off-peak');
assert(!isPeakTime(at(2026, 11, 9, 12, 0)), '12:00 is off-peak (window is half-open)');
assert(!isPeakTime(at(2026, 11, 9, 13, 59)), '13:59 is off-peak');
assert(isPeakTime(at(2026, 11, 9, 14, 0)), '14:00 is peak');
assert(isPeakTime(at(2026, 11, 9, 17, 59)), '17:59 is peak');
assert(!isPeakTime(at(2026, 11, 9, 18, 0)), '18:00 is off-peak');
assert(!isPeakTime(at(2026, 11, 8, 15, 0)), 'Sunday 15:00 is off-peak');
assert(isPeakTime(at(2026, 11, 13, 10, 0)), 'Friday 10:00 is peak');
assert(!isPeakTime(at(2026, 10, 1, 10, 0)), '2026-10-01 (National Day) is off-peak');
assert(!isPeakTime(at(2026, 10, 7, 10, 0)), '2026-10-07 (National Day) is off-peak');
assert(isPeakTime(at(2026, 10, 8, 10, 0)), '2026-10-08 (Thursday after the holiday) is peak');
assert(!isPeakTime(at(2026, 2, 20, 15, 0)), '2026-02-20 (Spring Festival) is off-peak');
assert(isPeakTime(at(2026, 2, 24, 10, 0)), '2026-02-24 (after Spring Festival) is peak');
assert(!isPeakTime(at(2027, 2, 5, 10, 0)), '2027-02-05 (Spring Festival) is off-peak');
assert(!isPeakTime(at(2027, 2, 14, 10, 0)), '2027-02-14 is a Sunday and off-peak');
assert(isPeakTime(at(2027, 2, 15, 10, 0)), '2027-02-15 (after Spring Festival) is peak');
assert(isPeakTime(at(2025, 12, 31, 10, 0)), 'a weekday outside the holiday table follows the weekday rule');
assert(!isPeakTime(undefined), 'missing event time is treated as off-peak');

// --- pricing ---------------------------------------------------------------
const oneMillionEach = usd(1_000_000, 1_000_000, 1_000_000, 1_000_000);
const flashOff = fold([header('deepseek-flash'), message(1, 1, 'deepseek-flash', oneMillionEach, OFF)]);
assert(def.wire.view(flashOff).costCny === '5.02000000', 'flash off-peak: 1 + 0.02 + 4 (cache write free)');
assert(def.wire.view(flashOff).unpricedTokens === 0, 'priced usage is not marked unpriced');
const flashPeak = fold([header('deepseek-flash'), message(1, 1, 'deepseek-flash', oneMillionEach, PEAK)]);
assert(def.wire.view(flashPeak).costCny === '10.04000000', 'flash peak: 2 + 0.04 + 8');
const proOff = fold([header('deepseek-v4-pro'), message(1, 1, 'deepseek-v4-pro', oneMillionEach, OFF)]);
assert(def.wire.view(proOff).costCny === '18.15000000', 'pro off-peak: 4.5 + 0.15 + 13.5');
const proPeak = fold([header('deepseek-v4-pro'), message(1, 1, 'deepseek-v4-pro', oneMillionEach, PEAK)]);
assert(def.wire.view(proPeak).costCny === '36.30000000', 'pro peak: 9 + 0.30 + 27');
assert(def.wire.view(fold([header('deepseek-v4-flash'), message(1, 1, 'deepseek-v4-flash', oneMillionEach, PEAK)])).costCny === '10.04000000', 'deepseek-v4-flash is billed as Flash');
assert(def.wire.view(fold([header('deepseek-v4-flash-vision-exp'), message(1, 1, 'deepseek-v4-flash-vision-exp', oneMillionEach, PEAK)])).costCny === '10.04000000', 'deepseek-v4-flash-vision-exp is billed as Flash');
assert(def.wire.view(fold([message(1, 1, 'deepseek-flash', usd(0, 0), 0)])).costCny === '0.00000000', 'zero tokens cost nothing');
const tiny = fold([message(1, 1, 'deepseek-flash', usd(1, 0, 0, 0), OFF)]);
assert(def.wire.view(tiny).costCny === '0.00000100', 'one uncached input token off-peak costs 1e-8 CNY x 100');

// --- model source ----------------------------------------------------------
// assistant/message is priced by its own model source, not the last route.
const ownModel = fold([header('deepseek-v4-pro'), message(1, 1, 'deepseek-flash', oneMillionEach, OFF)]);
assert(def.wire.view(ownModel).costCny === '5.02000000', 'assistant/message uses its own source model');
// assistant/attempt has no source, so it falls back to the last request route.
const attemptPriced = fold([header('deepseek-v4-pro'), attempt(1, 1, oneMillionEach, OFF)]);
assert(def.wire.view(attemptPriced).costCny === '18.15000000', 'assistant/attempt uses the request route model');
// Without a route, an attempt is unpriced.
const attemptNoRoute = fold([attempt(1, 1, oneMillionEach, OFF)]);
assert(def.wire.view(attemptNoRoute).costCny === '0.00000000' && def.wire.view(attemptNoRoute).unpricedTokens === 4_000_000, 'usage with no known model is unpriced');
// A source without a model falls back to the route.
const fallbackSource = fold([header('deepseek-flash'), message(1, 1, null, oneMillionEach, OFF)]);
assert(def.wire.view(fallbackSource).costCny === '5.02000000', 'non-model source falls back to the request route');

// --- replacement slot (mirrors tokenUsage) --------------------------------
const small = usd(100, 10);
const large = usd(1000, 100);
let state = fold([message(1, 1, 'deepseek-flash', small, OFF)]);
const firstCost = def.wire.view(state).costCny;
state = def.apply(state, message(1, 1, 'deepseek-flash', large, OFF));
assert(def.wire.view(state).costCny === '0.00140000' && def.wire.view(state).costCny !== firstCost, 'a later sample for the same turn/step replaces the earlier one');
state = def.apply(state, message(1, 2, 'deepseek-flash', small, OFF));
assert(def.wire.view(state).costCny === '0.00154000', 'a new step adds to the total');
state = def.apply(state, message(2, 1, 'deepseek-flash', small, OFF));
assert(def.wire.view(state).costCny === '0.00168000', 'a new turn adds to the total');

// attempt -> settled message of the same slot replaces the attempt cost
state = fold([header('deepseek-flash'), attempt(1, 1, small, OFF)]);
assert(def.wire.view(state).costCny === '0.00014000', 'an attempt with a stream usage chunk contributes a cost');
const replaced = def.apply(state, message(1, 1, 'deepseek-v4-pro', large, OFF));
assert(def.wire.view(replaced).costCny === '0.00585000', 'the settled message replaces the attempt sample (and re-prices by its model)');

// an identical sample returns the same state reference
state = fold([message(1, 1, 'deepseek-flash', large, OFF)]);
assert(def.apply(state, message(1, 1, 'deepseek-flash', large, OFF)) === state, 'an identical sample is a no-op');
assert(def.apply(state, { type: 'user/message', time: 0, data: {} }) === state, 'unrelated events are a no-op');
assert(def.apply(state, message(2, 2, 'deepseek-flash', undefined, OFF)) === state, 'usage-less settlements are a no-op');
assert(def.apply(state, { type: 'assistant/attempt', time: 0, data: { turn: 3, step: 3, stream: [] } }) === state, 'usage-less attempts are a no-op');
assert(def.apply(state, retry(9, 9)) === state, 'retry for another slot is a no-op');

// llm/retry-started closes the slot so the retried attempt adds
state = fold([message(1, 1, 'deepseek-flash', large, OFF)]);
const once = def.wire.view(state).costCny;
state = def.apply(state, retry(1, 1));
assert(state.last === null && def.wire.view(state).costCny === once, 'retry closes the replacement slot and keeps the total');
state = def.apply(state, message(1, 1, 'deepseek-flash', large, OFF));
assert(def.wire.view(state).costCny === '0.00280000', 'the retried attempt adds on top of the first');
state = def.apply(state, retry(1, 1));
state = def.apply(state, message(1, 1, 'deepseek-flash', large, OFF));
assert(def.wire.view(state).costCny === '0.00420000', 'a second retry adds again');

// v2 settlement: assistant/message carries its usage only in the stream
const streamOnly = {
  type: 'assistant/message', time: OFF,
  data: { turn: 1, step: 1, message: { role: 'assistant', source: { kind: 'model', model: 'deepseek-flash' } },
    stream: [{ type: 'chunk', chunk: { type: 'usage', usage: large } }] },
};
assert(def.wire.view(fold([streamOnly])).costCny === '0.00140000', 'assistant/message without top-level usage falls back to its stream usage chunk');

// --- unpriced models ---------------------------------------------------------
const unknown = usd(100, 50, 20, 10);
state = fold([header('some-other-model'), message(1, 1, 'some-other-model', unknown, OFF)]);
equal(def.wire.view(state), { costCny: '0.00000000', unpricedTokens: 180 }, 'an unknown model costs nothing and is marked as unpriced tokens');
state = def.apply(state, message(1, 1, 'deepseek-flash', unknown, OFF));
const repriced = def.wire.view(state);
assert(repriced.unpricedTokens === 0 && repriced.costCny === '0.00030040', 'a priced replacement clears the unpriced tokens (unpriced becomes priced)');
state = fold([header('deepseek-flash'), message(1, 1, 'deepseek-flash', small, OFF), message(1, 2, 'unknown-model', unknown, OFF)]);
assert(def.wire.view(state).unpricedTokens === 180 && def.wire.view(state).costCny === '0.00014000', 'unpriced attempts add to the marker without touching the cost');
state = def.apply(state, message(1, 2, 'unknown-model', usd(1, 1), OFF));
assert(def.wire.view(state).unpricedTokens === 2, 'an unpriced sample for the same slot replaces the earlier unpriced tokens');

// --- state transition details ------------------------------------------------
// request/header switches the route without changing the published view identity.
const beforeRoute = fold([header('deepseek-flash'), message(1, 1, 'deepseek-flash', small, OFF)]);
const afterRoute = def.apply(beforeRoute, header('deepseek-v4-pro'));
assert(afterRoute.route === 'deepseek-v4-pro' && afterRoute !== beforeRoute, 'a request/header updates the route');
assert(def.wire.view(afterRoute) === def.wire.view(beforeRoute), 'route-only changes reuse the same view reference');
assert(def.apply(afterRoute, header('deepseek-v4-pro')) === afterRoute, 'an unchanged request/header is a no-op');
assert(def.apply(beforeRoute, header('deepseek-flash')) === beforeRoute, 'a route equal to the current route is a no-op');
assert(def.apply(beforeRoute, { type: 'request/header', time: 0, data: { header: { config: { model: 5 } } } }).route === null, 'a non-string model clears the route');

// a cost change publishes a new view object
const beforeView = def.wire.view(beforeRoute);
const afterCost = def.apply(beforeRoute, message(1, 2, 'deepseek-flash', small, OFF));
assert(def.wire.view(afterCost) !== beforeView, 'a cost change produces a new view identity');

// the view matches its own schema after each of these transitions and survives JSON
for (const sample of [afterCost, replaced, state, attemptNoRoute, afterRoute]) {
  const round = JSON.parse(JSON.stringify(sample));
  assert(def.stateSchema.parse(round) !== null && def.wire.view(round).costCny === def.wire.view(sample).costCny, 'state round-trips through JSON');
  assert(def.wire.viewSchema.parse(def.wire.view(sample)) !== null, 'view passes viewSchema');
}
for (const badView of [null, 'x', { costCny: '1.00000000' }, { costCny: '1.00000000', unpricedTokens: -1 }, { costCny: '1.00000000', unpricedTokens: 0, extra: 1 }]) {
  let threw = false;
  try { def.wire.viewSchema.parse(badView); } catch { threw = true; }
  assert(threw, 'viewSchema rejects malformed view ' + JSON.stringify(badView));
}

console.log(failures ? 'FAILED: ' + failures : 'ALL PASS');
process.exit(failures ? 1 : 0);
