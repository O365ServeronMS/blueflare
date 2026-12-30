// Worker alerts: what needs a person, sent to a Telegram chat (config.js ALERT_TELEGRAM_*) and always
// logged as `[worker] ALERT …`. Fed by the end of every sync cycle, whoever drove it (workerCycle.js
// onSettled). It says a thing once when it starts, once a day while it lasts, and once when it is over
// (OBSERVABILITY.md "Alerts"). A worker that is not running reports nothing.
import { summarizeOutcome } from './workerCycle.js';

const SEND_TIMEOUT_MS = 10000;
const STATE_TIMEOUT_MS = 3000;
const REMIND_MS = 24 * 60 * 60 * 1000;
const DETAIL_CHARS = 300;
// Cycles in a row before a failure is worth a message: one bad answer or a provider's hiccup is not.
const REPEATED = 3;

/** Error texts may quote a request: its query string (keys, cursors) stays out of a third party's chat. */
const publicText = (text) => String(text ?? '').replace(/(https?:\/\/[^\s?"']+)\?[^\s"']*/g, '$1').replace(/\s+/g, ' ').trim().slice(0, DETAIL_CHARS);

const vietnamTime = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit'
});
function clock(ms) {
  const { hour, minute, day, month } = Object.fromEntries(vietnamTime.formatToParts(ms).map(({ type, value }) => [type, value]));
  return hour + ':' + minute + ' ' + day + '/' + month;
}

/**
 * `send(text)` for the configured chat, or null when it is not configured. Rejects when Telegram does not
 * take the message; the bot token is part of the URL, so neither it nor the URL is ever in the error.
 */
export function telegramSender({ alertTelegramBotToken: token, alertTelegramChatId: chatId }, { transport = fetch, logger = console } = {}) {
  if (!token || !chatId) {
    if (token || chatId) logger.warn('[worker] alerts are only logged: set both ALERT_TELEGRAM_BOT_TOKEN and ALERT_TELEGRAM_CHAT_ID');
    return null;
  }
  return async (text) => {
    let response;
    try {
      response = await transport('https://api.telegram.org/bot' + token + '/sendMessage', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
      });
    } catch (error) {
      throw new Error('telegram unreachable: ' + (error?.cause?.code || error?.name || 'network error'));
    }
    if (response.ok) return;
    const body = await response.json().catch(() => ({}));
    throw new Error('telegram HTTP ' + response.status + ': ' + String(body?.description ?? '').slice(0, 200));
  };
}

/** Why the stale lane kept sources it had confirmed dead, or null. */
function staleGuardDetail({ guarded = 0, capped = 0 }) {
  const parts = [];
  if (guarded) parts.push('nhà cung cấp không trả lời cả phim đang sống, giữ lại ' + guarded + ' nguồn');
  if (capped) parts.push('chạm giới hạn xoá trong ngày, giữ lại ' + capped + ' phim');
  return parts.length ? parts.join('; ') : null;
}

/**
 * What one finished cycle says about each watched thing: { key, failed, detail, after, name }. A thing it
 * says nothing about (a skipped phase, a pass with nothing due, a stop) is left out and keeps its state.
 */
export function cycleSignals(outcome, orchestrator) {
  const { cycle, kind } = outcome;
  const signals = [];
  const add = (key, name, detail, after = REPEATED) => signals.push({ key, name, failed: detail !== null, detail, after });
  for (const { name, skipped, stats, failure } of cycle.results) {
    if (skipped || (!failure && stats.checked === 0)) continue;
    add('phase:' + name, 'Bước ' + name, failure ?? null);
    // Said by a pass that had sources to retire; they come back a day later, so three in a row never happens.
    if (name === 'stale-sources' && stats?.wouldMark > 0) add('stale-guard', 'Chặn xoá phim hàng loạt', staleGuardDetail(stats), 1);
  }
  // From a stop signal on the internal driver's phases skip: that cycle ends without an error, but it did not complete.
  const stopped = kind === 'stopping' || cycle.results.some(({ skipped }) => skipped === 'stopping');
  if (!kind && !stopped) add('cycle', 'Chu kỳ đồng bộ', null);
  else if (!stopped) {
    const { phase, error } = summarizeOutcome(outcome);
    add('cycle', 'Chu kỳ đồng bộ', 'dừng ' + (phase ? 'ở ' + phase + ' ' : '') + '(' + kind + '): ' + error, kind === 'fatal' ? 1 : REPEATED);
  }
  // The worker drives a cycle itself only after two intervals without a completed n8n one.
  if (orchestrator === 'n8n') {
    if (cycle.driver === 'internal') add('n8n', 'n8n', 'không hoàn tất chu kỳ nào, worker đang tự chạy', 1);
    else if (!kind) add('n8n', 'n8n', null);
  }
  return signals;
}

/**
 * `send` (null: log only), `load`/`save` the state { [key]: { count, since, sentAt } }. State that cannot
 * be loaded or saved costs at most a repeated message; a message that cannot be sent is tried again at the
 * next cycle that says the same. `watch` (opsSignals.js): `async () => signals`, asked after every cycle.
 */
export function createAlerts({ send, load, save, orchestrator, watch = async () => [], now = Date.now, logger = console }) {
  let state = null;
  let queue = Promise.resolve();
  const bounded = (promise) => Promise.race([
    promise,
    new Promise((_, reject) => { setTimeout(() => reject(new Error('timed out')), STATE_TIMEOUT_MS).unref(); })
  ]);

  /** The message of one signal, or null, and the state its delivery leaves behind (undefined: forget it). */
  function decide({ key, name, failed, detail, after }) {
    const known = state[key];
    if (!failed) {
      return { text: known?.sentAt ? '✅ ' + name + ' đã chạy lại bình thường (lỗi từ ' + clock(known.since) + ')' : null, next: undefined };
    }
    const entry = { count: (known?.count ?? 0) + 1, since: known?.since ?? now(), ...(known?.sentAt ? { sentAt: known.sentAt } : {}) };
    state[key] = entry; // counted whether or not the message arrives
    const due = entry.sentAt ? now() - entry.sentAt >= REMIND_MS : entry.count >= after;
    if (!due) return { text: null, next: entry };
    const times = entry.count > 1 ? ' ' + entry.count + (key.startsWith('loop:') ? ' lượt' : ' chu kỳ') + ' liền, từ ' + clock(entry.since) : '';
    return { text: '⚠️ ' + name + (entry.sentAt ? ' vẫn lỗi' : ' lỗi') + times + ': ' + publicText(detail), next: { ...entry, sentAt: now() } };
  }

  async function handle(signals) {
    state ??= await bounded(load()).catch(() => null) ?? {};
    const before = JSON.stringify(state);
    const settle = (decided) => decided.forEach(({ key, next }) => { if (next) state[key] = next; else delete state[key]; });
    const decided = signals.map((signal) => ({ key: signal.key, ...decide(signal) }));
    settle(decided.filter(({ text }) => !text));
    const news = decided.filter(({ text }) => text);
    if (news.length) {
      for (const { text } of news) logger.warn('[worker] ALERT ' + text);
      try {
        await send?.(['FilmBluesia', ...news.map(({ text }) => text)].join('\n').slice(0, 4000));
        settle(news);
      } catch (error) {
        logger.warn('[worker] alert not sent', error.message);
      }
    }
    if (JSON.stringify(state) !== before) await bounded(save(state)).catch(() => {});
  }

  const enqueue = (read) => {
    queue = queue.then(async () => handle(await read())).catch((error) => logger.error('[worker] alert handling failed', error));
  };

  return {
    /** Never throws and never holds up the cycle. */
    cycleEnded(outcome) {
      enqueue(async () => [...cycleSignals(outcome, orchestrator), ...await bounded(watch()).catch(() => [])]);
    },
    /** At startup: the process before this one died inside its cycle or before its first, so nobody told that it failed. */
    cycleCut() {
      enqueue(async () => [{ key: 'cycle', name: 'Chu kỳ đồng bộ', failed: true, detail: 'worker chết giữa chu kỳ hoặc trước chu kỳ đầu (crash, hết RAM hoặc bị kill)', after: REPEATED }]);
    },
    /** One turn of a loop that runs outside the cycle (AI match, weekly audit): its error, or null when it worked. */
    loopTurn(key, name, error, after = REPEATED) {
      enqueue(async () => [{ key: 'loop:' + key, name, failed: Boolean(error), detail: error ? String(error.message ?? error) : null, after }]);
    },
    flush: () => queue
  };
}
