/**
 * Host half of the dsh-balance bundle.
 *
 * The client half reads the signed-in account's remaining credit. This half
 * registers one durable session projection that estimates how much the
 * conversation's model calls cost so far, priced with DeepSeek's published
 * CNY list prices. It is an estimate: the bill is settled by DeepSeek.
 * @module @local/dsh-balance
 */

/** Cordis plugin name. */
export const name = 'dsh-balance';

/** The projection registry must be ready before this plugin activates. */
export const inject = ['sessionProjections'];

/** Projection key; client.js reads it through props.useProjection(). */
export const COST_PROJECTION_KEY = 'dshBalanceCost';

/** One persisted cost unit is 1e-8 CNY, so every per-token price is an integer. */
const COST_UNIT = 100000000n;

/**
 * DeepSeek official pay-as-you-go prices in CNY per million tokens, converted
 * to cost units per token: [cache-hit input, cache-miss input, output].
 * Cache writes are not charged on DeepSeek's automatic cache.
 */
const FLASH = { offPeak: [2n, 100n, 400n], peak: [4n, 200n, 800n] };
const PRO = { offPeak: [15n, 450n, 1350n], peak: [30n, 900n, 2700n] };
const PRICING = new Map([
  ['deepseek-flash', FLASH],
  // Retired names still served by the same Flash model at the Flash prices.
  ['deepseek-v4-flash', FLASH],
  ['deepseek-v4-flash-vision-exp', FLASH],
  ['deepseek-v4-pro', PRO],
]);

const pad = (value) => String(value).padStart(2, '0');

/** Statutory holidays (all days off, per State Council notices), Beijing dates. */
const HOLIDAY_RANGES = [
  // 2026
  ['2026-01-01', '2026-01-03'],
  ['2026-02-15', '2026-02-23'],
  ['2026-04-04', '2026-04-06'],
  ['2026-05-01', '2026-05-05'],
  ['2026-06-19', '2026-06-21'],
  ['2026-09-25', '2026-09-27'],
  ['2026-10-01', '2026-10-07'],
  // 2027
  ['2027-01-01', '2027-01-03'],
  ['2027-02-05', '2027-02-13'],
  ['2027-04-03', '2027-04-05'],
  ['2027-05-01', '2027-05-05'],
  ['2027-06-09', '2027-06-09'],
  ['2027-09-15', '2027-09-15'],
  ['2027-10-01', '2027-10-07'],
];

const HOLIDAYS = new Set();
for (const [start, end] of HOLIDAY_RANGES) {
  const cursor = new Date(start + 'T00:00:00Z');
  const last = new Date(end + 'T00:00:00Z');
  while (cursor.getTime() <= last.getTime()) {
    HOLIDAYS.add(`${cursor.getUTCFullYear()}-${pad(cursor.getUTCMonth() + 1)}-${pad(cursor.getUTCDate())}`);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
}

/**
 * DeepSeek's peak window: Beijing time Mon–Fri (excluding statutory holidays)
 * 09:00–12:00 and 14:00–18:00. Every other moment is off-peak. Only the
 * 2026–2027 statutory holiday tables are built in; other years fall back to
 * the weekday rule.
 * @param timeMs - epoch milliseconds of the usage event.
 * @returns true when the peak price applies.
 */
export function isPeakTime(timeMs) {
  if (typeof timeMs !== 'number' || !Number.isFinite(timeMs)) return false;
  const beijing = new Date(timeMs + 8 * 60 * 60 * 1000);
  const day = beijing.getUTCDay();
  if (day === 0 || day === 6) return false;
  const date = `${beijing.getUTCFullYear()}-${pad(beijing.getUTCMonth() + 1)}-${pad(beijing.getUTCDate())}`;
  if (HOLIDAYS.has(date)) return false;
  const minutes = beijing.getUTCHours() * 60 + beijing.getUTCMinutes();
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60);
}

/** A non-negative integer token count from one usage sample. */
function count(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

/** All four provider token buckets of one sample, for the unpriced marker. */
function tokenTotal(usage) {
  return count(usage.inputTokens) + count(usage.outputTokens)
    + count(usage.cacheReadTokens) + count(usage.cacheWriteTokens);
}

/** @returns the cost in COST_UNIT units, or null when the model has no price. */
function priceUsage(model, usage, timeMs) {
  const table = typeof model === 'string' ? PRICING.get(model.toLowerCase()) : undefined;
  if (table === undefined) return null;
  const [hit, miss, output] = isPeakTime(timeMs) ? table.peak : table.offPeak;
  return BigInt(count(usage.inputTokens)) * miss
    + BigInt(count(usage.cacheReadTokens)) * hit
    + BigInt(count(usage.outputTokens)) * output;
}

/** @returns the stream's final usage chunk, mirroring lastAssistantStreamChunk(). */
function streamUsage(stream) {
  if (!Array.isArray(stream)) return undefined;
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index];
    if (record !== null && typeof record === 'object' && record.type === 'chunk'
      && record.chunk !== null && typeof record.chunk === 'object' && record.chunk.type === 'usage') {
      return record.chunk.usage;
    }
  }
  return undefined;
}

/**
 * The provider usage one Assistant settlement reports, using the same sources
 * as DSH's own tokenUsage fold. A usage-less attempt reports undefined.
 */
function usageOf(event) {
  if (event.type === 'assistant/message' && event.data !== null && typeof event.data === 'object'
    && event.data.usage !== undefined) {
    return event.data.usage;
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined;
  return streamUsage(event.data.stream);
}

/** @returns the exact CNY decimal string with eight fractional digits. */
function formatCny(units) {
  const whole = units / COST_UNIT;
  const fraction = (units % COST_UNIT).toString().padStart(8, '0');
  return `${whole}.${fraction}`;
}

/** Hand-rolled schema: the bundle ships without a zod dependency. */
const nonNegativeInteger = (value) => Number.isSafeInteger(value) && value >= 0;
const unitsText = (value) => typeof value === 'string' && /^(0|[1-9][0-9]{0,30})$/.test(value);

const stateSchema = {
  parse(input) {
    const bad = () => new TypeError('dsh-balance: invalid dshBalanceCost state');
    if (input === null || typeof input !== 'object' || Array.isArray(input)) throw bad();
    if (Object.keys(input).length !== 5) throw bad();
    const { costUnits, unpricedTokens, last, route, view } = input;
    if (!unitsText(costUnits) || !nonNegativeInteger(unpricedTokens)) throw bad();
    if (route !== null && typeof route !== 'string') throw bad();
    if (last !== null) {
      if (last === undefined || typeof last !== 'object' || Array.isArray(last)
        || Object.keys(last).length !== 4
        || !nonNegativeInteger(last.turn) || !nonNegativeInteger(last.step)
        || !unitsText(last.costUnits) || !nonNegativeInteger(last.unpricedTokens)) throw bad();
    }
    viewSchema.parse(view);
    // The cached view is derived data: it must agree with the persisted fold.
    if (view.costCny !== formatCny(BigInt(costUnits)) || view.unpricedTokens !== unpricedTokens) throw bad();
    return input;
  },
};

const viewSchema = {
  parse(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== 2
      || typeof value.costCny !== 'string' || !/^(0|[1-9][0-9]{0,30})\.[0-9]{8}$/.test(value.costCny)
      || !nonNegativeInteger(value.unpricedTokens)) {
      throw new TypeError('dsh-balance: invalid dshBalanceCost view');
    }
    return value;
  },
};

/**
 * Session projection unit. Every priced model call contributes its usage cost;
 * a later sample for the same (turn, step) replaces the earlier one, exactly
 * like DSH's tokenUsage replacement slot. `llm/retry-started` closes the slot
 * so the retried attempt adds instead of replacing.
 */
export const costProjectionDefinition = {
  key: COST_PROJECTION_KEY,
  stateVersion: 1,
  stateSchema,
  init: () => ({
    costUnits: '0',
    unpricedTokens: 0,
    last: null,
    route: null,
    view: { costCny: '0.00000000', unpricedTokens: 0 },
  }),
  apply(state, event) {
    if (event.type === 'llm/retry-started') {
      return state.last !== null && state.last.turn === event.data.turn && state.last.step === event.data.step
        ? { ...state, last: null }
        : state;
    }
    if (event.type === 'request/header') {
      const config = event.data && event.data.header && event.data.header.config;
      const model = config !== null && typeof config === 'object' && typeof config.model === 'string'
        ? config.model
        : null;
      return model === state.route ? state : { ...state, route: model };
    }
    if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state;
    const sample = usageOf(event);
    if (sample === undefined || sample === null || typeof sample !== 'object') return state;
    const { turn, step } = event.data;
    let model = null;
    if (event.type === 'assistant/message') {
      const source = event.data.message && event.data.message.source;
      if (source && source.kind === 'model' && typeof source.model === 'string') model = source.model;
    }
    if (model === null) model = state.route;
    const priced = priceUsage(model, sample, event.time);
    const contributed = priced === null ? 0n : priced;
    const contributedUnpriced = priced === null ? tokenTotal(sample) : 0;
    const previous = state.last !== null && state.last.turn === turn && state.last.step === step
      ? state.last
      : null;
    if (previous !== null && previous.costUnits === String(contributed)
      && previous.unpricedTokens === contributedUnpriced) {
      return state;
    }
    const total = BigInt(state.costUnits) - (previous === null ? 0n : BigInt(previous.costUnits)) + contributed;
    const unpricedTokens = state.unpricedTokens - (previous === null ? 0 : previous.unpricedTokens) + contributedUnpriced;
    const costCny = formatCny(total);
    const view = costCny === state.view.costCny && unpricedTokens === state.view.unpricedTokens
      ? state.view
      : { costCny, unpricedTokens };
    return {
      costUnits: String(total),
      unpricedTokens,
      last: { turn, step, costUnits: String(contributed), unpricedTokens: contributedUnpriced },
      route: state.route,
      view,
    };
  },
  wire: {
    viewSchema,
    view: (state) => state.view,
    summary: false,
  },
};

/**
 * Cordis entry. Awaiting the registration during activation keeps the unit
 * attached to this plugin's fiber, so unloading the bundle releases it.
 */
export async function apply(ctx) {
  await ctx.sessionProjections.register(costProjectionDefinition);
}
