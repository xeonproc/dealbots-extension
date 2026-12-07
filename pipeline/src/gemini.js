import { config } from "./config.js";

// Free-tier Gemini Developer API. One generateContent prompt per daily run
// (every pick together). Transient failures are retried, then one fallback
// model is tried. No tools: grounding is not part of these models' free
// tier and must not be enabled. The key stays in a header so it is not
// written into the URL or into retry logs.
const GEMINI_API_ORIGIN = "https://generativelanguage.googleapis.com";

// Four tries on the primary model: the first call, then waits near 10s,
// 30s, and 60s. Two tries on the fallback (one wait, the 10s step).
// Jitter is ±20%. A Retry-After header replaces that step and is capped
// at 60s. A shared sleep budget stops a huge header from stacking the
// waits past ~2.5 minutes, under the ~5 minute ceiling for added delay.
const PRIMARY_ATTEMPTS = 4;
const FALLBACK_ATTEMPTS = 2;
const BACKOFF_MS = [10_000, 30_000, 60_000];
const RETRY_AFTER_CAP_MS = 60_000;
const SLEEP_BUDGET_MS = 140_000;
const REQUEST_TIMEOUT_MS = 25_000;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

let sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let randomUnit = () => Math.random();

// Tests inject a fake sleep (and a fixed random) so backoff does not wait
// on the clock. Pass a non-function to restore the real timer.
export function setGeminiSleep(fn) {
  sleep = typeof fn === "function" ? fn : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
}

export function setGeminiRandom(fn) {
  randomUnit = typeof fn === "function" ? fn : Math.random;
}

export function geminiApiKey() {
  return (process.env.GEMINI_API_KEY || "").trim();
}

export function geminiModel() {
  return (process.env.GEMINI_MODEL || "").trim() || config.geminiModel;
}

// Empty, "off", or "none" skips the second model. The same id as the
// primary is skipped too, so a fallback is never a second copy of the
// model that just failed.
export function geminiFallbackModel() {
  const fromEnv = (process.env.GEMINI_FALLBACK_MODEL ?? "").trim();
  const fallback = fromEnv || config.geminiFallbackModel;
  if (!fallback || /^(none|off)$/i.test(fallback)) return "";
  if (fallback === geminiModel()) return "";
  return fallback;
}

function stripCodeFence(text) {
  return text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
}

function textFromGemini(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const texts = parts
    .filter((part) => part && part.thought !== true && typeof part.text === "string")
    .map((part) => part.text);
  if (texts.length === 0) {
    const reason = data?.candidates?.[0]?.finishReason || data?.promptFeedback?.blockReason || "none";
    throw new Error(`Gemini response had no text (finishReason: ${reason}).`);
  }
  return texts.join("");
}

function redact(text, apiKey) {
  const raw = String(text ?? "");
  if (!apiKey) return raw;
  return raw.split(apiKey).join("[redacted]");
}

function clip(text) {
  const oneLine = String(text ?? "").replace(/\s+/g, " ").trim();
  if (oneLine.length <= 300) return oneLine;
  return `${oneLine.slice(0, 300)}…`;
}

function failureError(model, status, detail, apiKey) {
  const clipped = clip(redact(detail, apiKey));
  const err = new Error(
    clipped
      ? `Gemini API request failed: ${status} ${clipped} (model=${model})`
      : `Gemini API request failed: ${status} (model=${model})`
  );
  err.status = status;
  err.model = model;
  return err;
}

function isAssertionError(err) {
  return Boolean(err && (err.name === "AssertionError" || err.code === "ERR_ASSERTION"));
}

function transportStatus(err) {
  const name = err && err.name;
  const message = String((err && err.message) || "");
  if (name === "TimeoutError" || name === "AbortError" || /timeout/i.test(message)) return "timeout";
  return "network";
}

// Retry-After is either delta-seconds or an HTTP date. Invalid values
// return null so the caller uses the scheduled backoff instead.
function parseRetryAfterMs(header, now = Date.now()) {
  const value = String(header ?? "").trim();
  if (!value) return null;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const seconds = Number(value);
    if (!Number.isFinite(seconds)) return null;
    return Math.max(0, Math.round(seconds * 1000));
  }
  const when = Date.parse(value);
  if (!Number.isFinite(when)) return null;
  return Math.max(0, when - now);
}

function plannedWaitMs(failedIndex, response) {
  const header = response?.headers?.get?.("retry-after");
  if (header != null && String(header).trim() !== "") {
    const parsed = parseRetryAfterMs(header);
    if (parsed != null) return Math.min(parsed, RETRY_AFTER_CAP_MS);
  }
  const base = BACKOFF_MS[Math.min(failedIndex, BACKOFF_MS.length - 1)];
  const delta = Math.round(base * 0.2);
  const offset = Math.round((randomUnit() * 2 - 1) * delta);
  return base + offset;
}

function makeBudget(total) {
  let remaining = total;
  return {
    take(desired) {
      if (desired <= 0) return 0;
      if (remaining <= 0) return null;
      const wait = Math.min(desired, remaining);
      remaining -= wait;
      return wait;
    },
  };
}

async function requestModel(model, prompt, maxOutputTokens, apiKey) {
  const url = `${GEMINI_API_ORIGIN}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens,
          responseMimeType: "application/json",
          responseSchema: {
            type: "ARRAY",
            items: { type: "STRING" },
          },
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (isAssertionError(err)) throw err;
    const status = transportStatus(err);
    return {
      ok: false,
      retryable: true,
      status,
      error: failureError(model, status, err && err.message, apiKey),
    };
  }

  if (!res.ok) {
    let body = "";
    try {
      body = await res.text();
    } catch {
      body = "";
    }
    return {
      ok: false,
      retryable: RETRYABLE_STATUS.has(res.status),
      status: res.status,
      response: res,
      error: failureError(model, res.status, body, apiKey),
    };
  }

  let data;
  try {
    data = await res.json();
  } catch (err) {
    return {
      ok: false,
      retryable: false,
      status: "parse",
      error: failureError(model, "parse", err && err.message, apiKey),
    };
  }

  let cleaned;
  try {
    cleaned = stripCodeFence(textFromGemini(data));
  } catch (err) {
    err.status = "empty";
    return { ok: false, retryable: false, status: "empty", error: err };
  }

  try {
    return { ok: true, value: JSON.parse(cleaned) };
  } catch (err) {
    const reason = data?.candidates?.[0]?.finishReason || "unknown";
    const error = new Error(
      `Failed to parse Gemini's reply as JSON (finishReason: ${reason}, ` +
        `${cleaned.length} chars): ${err.message}\n---\n${cleaned}\n---`
    );
    error.status = "parse";
    return { ok: false, retryable: false, status: "parse", error };
  }
}

async function callModel(model, prompt, maxOutputTokens, apiKey, maxAttempts, budget) {
  let last;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    last = await requestModel(model, prompt, maxOutputTokens, apiKey);
    if (last.ok) return last.value;

    const moreAttempts = attempt < maxAttempts && last.retryable;
    const waitMs = moreAttempts ? budget.take(plannedWaitMs(attempt - 1, last.response)) : null;
    const retrying = moreAttempts && waitMs != null;
    // Status and model only. The key is not in this line, and neither is
    // the response body (that can be large; the thrown error keeps a clip).
    console.warn(
      `[gemini] model=${model} status=${last.status} attempt=${attempt}/${maxAttempts}` +
        (retrying ? ` retrying in ${waitMs}ms` : " not retrying")
    );
    if (!retrying) break;
    if (waitMs > 0) await sleep(waitMs);
  }
  throw last.error;
}

// Sends `prompt`, expects a raw JSON value back, and returns it parsed.
// Retries 429, 500, 502, 503, 504, network errors, and timeouts. Does not
// retry 400, 401, 403, or 404. If the primary model still fails, tries
// geminiFallbackModel() with fewer attempts. Throws if both fail, or if
// there is no API key, so the caller can publish the template blurb.
export async function callGeminiJSON(prompt, { maxOutputTokens = 2048 } = {}) {
  const apiKey = geminiApiKey();
  if (!apiKey) throw new Error("GEMINI_API_KEY not set");

  const primary = geminiModel();
  const budget = makeBudget(SLEEP_BUDGET_MS);
  try {
    return await callModel(primary, prompt, maxOutputTokens, apiKey, PRIMARY_ATTEMPTS, budget);
  } catch (primaryErr) {
    if (isAssertionError(primaryErr)) throw primaryErr;
    const fallback = geminiFallbackModel();
    if (!fallback) throw primaryErr;
    const status = primaryErr && primaryErr.status != null ? primaryErr.status : "error";
    console.warn(`[gemini] model=${primary} status=${status} failed; trying model=${fallback}`);
    try {
      const value = await callModel(
        fallback,
        prompt,
        maxOutputTokens,
        apiKey,
        FALLBACK_ATTEMPTS,
        budget
      );
      console.warn(`[gemini] model=${fallback} succeeded after ${primary} failed`);
      return value;
    } catch (fallbackErr) {
      if (isAssertionError(fallbackErr)) throw fallbackErr;
      const error = new Error(
        `Gemini primary ${primary} failed (${primaryErr.message}); fallback ${fallback} failed (${fallbackErr.message})`
      );
      error.status = fallbackErr.status ?? primaryErr.status;
      throw error;
    }
  }
}
