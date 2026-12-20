import { debug } from './debug.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function _withTimeout(promise, ms, ac) {
  if (!ms) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        ac?.abort(`agl: provider call timed out after ${ms}ms`);
      } catch {}
      reject(new Error(`agl: provider call timed out after ${ms}ms`));
    }, ms);
  });
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function isRetryableProviderError(err) {
  if (err?.aborted === true || err?.userAbort === true) return false;
  const status = Number(err?.status);
  if (Number.isFinite(status)) {
    return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
  }
  const name = String(err?.name || '');
  const message = String(err?.message || err || '').toLowerCase();
  if (
    name === 'AbortError' &&
    /user stop|agent aborted|interrupted|aborted by user|user abort/.test(message)
  ) {
    return false;
  }
  if (name === 'AbortError' || message.includes('timed out') || message.includes('timeout')) return true;
  if (
    ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENETDOWN', 'ENETUNREACH', 'EAI_AGAIN'].includes(
      err?.code,
    )
  ) {
    return true;
  }
  return err?.retryable !== false;
}

export function abortError(reason = 'aborted') {
  const e = new Error(reason || 'aborted');
  e.name = 'AbortError';
  e.aborted = true;
  e.userAbort = true;
  return e;
}

export async function withProviderRetry(fn, opts = {}) {
  const attempts = Math.max(1, Number.isFinite(opts.attempts) ? Math.floor(opts.attempts) : 5);
  const baseMs = 1000;
  const maxMs = 30000;
  const timeoutMs = opts.timeoutMs ?? 180000;
  const signal = opts.signal;
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal?.aborted) {
      throw abortError(typeof signal.reason === 'string' ? signal.reason : 'user stop');
    }
    const attemptAc = new AbortController();
    const onOuterAbort = () => {
      try {
        attemptAc.abort(typeof signal?.reason === 'string' ? signal.reason : 'user stop');
      } catch {}
    };
    if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
    try {
      return await _withTimeout(
        Promise.resolve().then(() => fn({ signal: attemptAc.signal })),
        timeoutMs,
        attemptAc,
      );
    } catch (err) {
      lastErr = err;
      if (signal?.aborted || err?.aborted || err?.userAbort) {
        throw abortError(
          typeof signal?.reason === 'string' ? signal.reason : err?.message || 'user stop',
        );
      }
      if (attempt >= attempts || !isRetryableProviderError(err)) break;
      const backoff = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
      const wait = backoff + Math.floor(Math.random() * 250);
      console.warn(
        `agl: aigw call failed (${err?.name || 'Error'}: ${err?.message || err}); ` +
          `retry ${attempt}/${attempts - 1} in ${wait}ms`,
      );
      debug('agl retry.', { attempt, wait, error: String(err?.message || err) });
      await sleep(wait);
    } finally {
      if (signal) signal.removeEventListener('abort', onOuterAbort);
    }
  }
  throw lastErr;
}