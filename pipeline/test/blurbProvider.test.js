import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { addBlurbs, blurbProvider, templateBlurb } from "../src/rankWithClaude.js";
import { setGeminiRandom, setGeminiSleep } from "../src/gemini.js";

const feed = JSON.parse(readFileSync(new URL("../../extension/deals.json", import.meta.url), "utf8"));

const ENV_KEYS = [
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "GEMINI_FALLBACK_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_WORKSPACE_ID",
  "BLURB_PROVIDER",
];

const PRIMARY_MODEL = "gemini-3.5-flash-lite";
const FALLBACK_MODEL = "gemini-3.1-flash-lite";

function sampleDeals(count = 4) {
  return feed.deals.slice(0, count).map((deal) => ({
    ...deal,
    currentPrice: deal.currentPrice ?? deal.price,
  }));
}

function modelLine(deal) {
  const price = Number(deal.currentPrice ?? deal.price).toFixed(2);
  return `Plain note for ${deal.asin} at $${price}.`;
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function modelUrl(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

function errorResponse(status, message, headers = {}) {
  return jsonResponse({ error: { code: status, message } }, status, headers);
}

function captureWarn(fn) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => {
    lines.push(
      args
        .map((part) => (part instanceof Error ? part.message : String(part)))
        .join(" ")
    );
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.warn = original;
    })
    .then((result) => ({ result, lines }));
}

function geminiReply(lines) {
  return jsonResponse({
    candidates: [
      {
        finishReason: "STOP",
        content: { parts: [{ text: JSON.stringify(lines) }] },
      },
    ],
  });
}

async function withEnv(env, fn) {
  const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  // Fixed jitter (offset 0) and an instant sleep so retry tests stay fast
  // and the scheduled waits are exact. A test can replace the sleep.
  setGeminiSleep(async () => {});
  setGeminiRandom(() => 0.5);
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
    setGeminiSleep();
    setGeminiRandom();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  }
}

describe("blurb provider", { concurrency: false }, () => {
  test("default provider is gemini and a missing key publishes the template", async () => {
    await withEnv({ ANTHROPIC_API_KEY: "paid-key-must-not-be-used" }, async () => {
      assert.equal(blurbProvider(), "gemini");
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        throw new Error("fetch should not run");
      };
      const deals = sampleDeals();
      const blurred = await addBlurbs(deals);
      assert.equal(calls, 0);
      assert.equal(blurred.length, deals.length);
      for (let i = 0; i < deals.length; i += 1) {
        assert.equal(blurred[i].currentPrice, deals[i].currentPrice);
        assert.equal(blurred[i].priceClaim, deals[i].priceClaim);
        assert.equal(blurred[i].blurb, templateBlurb(deals[i]));
        assert.doesNotMatch(blurred[i].blurb, /amazon|walmart|target/i);
      }
    });
  });

  test("gemini path sends one free-tier call and keeps an honest model blurb", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const deals = sampleDeals();
      const lines = deals.map(modelLine);
      let calls = 0;
      const waits = [];
      setGeminiSleep(async (ms) => {
        waits.push(ms);
      });
      globalThis.fetch = async (url, init) => {
        calls += 1;
        const href = String(url);
        assert.equal(
          href,
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent"
        );
        assert.doesNotMatch(href, /test-gemini-key/);
        assert.equal(init.method, "POST");
        assert.equal(init.headers["x-goog-api-key"], "test-gemini-key");
        assert.ok(init.signal);
        const body = JSON.parse(init.body);
        assert.equal(body.tools, undefined);
        assert.equal(body.generationConfig.responseMimeType, "application/json");
        assert.equal(body.generationConfig.responseSchema.type, "ARRAY");
        const prompt = body.contents[0].parts[0].text;
        const products = prompt.slice(prompt.lastIndexOf("Products:"));
        assert.doesNotMatch(products, /amazon/i);
        const price = deals[0].currentPrice ?? deals[0].price;
        const pricePattern = String(price).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        assert.match(products, new RegExp(`"currentPrice": ${pricePattern}\\b`));
        assert.match(
          products,
          new RegExp(`"priceClaim": ${JSON.stringify(deals[0].priceClaim).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`)
        );
        return geminiReply(lines);
      };

      const blurred = await addBlurbs(deals);
      assert.equal(calls, 1);
      assert.deepEqual(waits, []);
      assert.deepEqual(
        blurred.map((deal) => deal.blurb),
        lines
      );
      assert.equal(blurred[2].price, deals[2].price);
      assert.equal(blurred[2].currentPrice, deals[2].currentPrice);
    });
  });

  test("gemini skips thought parts and a fenced JSON array", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key", GEMINI_MODEL: "gemini-3.5-flash-lite" }, async () => {
      const [deal] = sampleDeals(1);
      globalThis.fetch = async (url) => {
        assert.match(String(url), /models\/gemini-3\.5-flash-lite:generateContent$/);
        return jsonResponse({
          candidates: [
            {
              finishReason: "STOP",
              content: {
                parts: [
                  { thought: true, text: "invent $1.00 and mention Amazon" },
                  { text: "```json\n" + JSON.stringify([modelLine(deal)]) + "\n```" },
                ],
              },
            },
          ],
        });
      };
      const [blurred] = await addBlurbs([deal]);
      assert.equal(blurred.blurb, modelLine(deal));
    });
  });

  test("a rate limit, a network error, or a timeout retries both models, then the template", async () => {
    const deals = sampleDeals(2);
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const waits = [];
      setGeminiSleep(async (ms) => {
        waits.push(ms);
      });
      let calls = 0;
      const urls = [];
      globalThis.fetch = async (url) => {
        calls += 1;
        urls.push(String(url));
        return jsonResponse(
          { error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } },
          429
        );
      };
      const limited = await addBlurbs(deals);
      // 4 primary attempts + 2 fallback attempts, then the template.
      assert.equal(calls, 6);
      assert.deepEqual(waits, [10_000, 30_000, 60_000, 10_000]);
      assert.equal(urls.filter((url) => url === modelUrl(PRIMARY_MODEL)).length, 4);
      assert.equal(urls.filter((url) => url === modelUrl(FALLBACK_MODEL)).length, 2);
      assert.deepEqual(
        limited.map((deal) => deal.blurb),
        deals.map(templateBlurb)
      );

      waits.length = 0;
      urls.length = 0;
      globalThis.fetch = async (url) => {
        calls += 1;
        urls.push(String(url));
        throw new Error("network down");
      };
      const failed = await addBlurbs(deals);
      assert.equal(calls, 12);
      assert.deepEqual(waits, [10_000, 30_000, 60_000, 10_000]);
      assert.deepEqual(
        failed.map((deal) => deal.blurb),
        deals.map(templateBlurb)
      );

      waits.length = 0;
      globalThis.fetch = async () => {
        calls += 1;
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      };
      const timedOut = await addBlurbs(deals);
      assert.equal(calls, 18);
      assert.deepEqual(waits, [10_000, 30_000, 60_000, 10_000]);
      assert.deepEqual(
        timedOut.map((deal) => deal.blurb),
        deals.map(templateBlurb)
      );
    });
  });

  test("a 503 on the primary model retries once and keeps the model blurb", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const deals = sampleDeals(2);
      const lines = deals.map(modelLine);
      const waits = [];
      const urls = [];
      setGeminiSleep(async (ms) => {
        waits.push(ms);
      });
      let calls = 0;
      globalThis.fetch = async (url) => {
        calls += 1;
        urls.push(String(url));
        if (calls === 1) {
          return errorResponse(503, "This model is currently experiencing high demand. UNAVAILABLE");
        }
        return geminiReply(lines);
      };

      const { result, lines: warnings } = await captureWarn(() => addBlurbs(deals));
      assert.equal(calls, 2);
      assert.deepEqual(urls, [modelUrl(PRIMARY_MODEL), modelUrl(PRIMARY_MODEL)]);
      assert.deepEqual(waits, [10_000]);
      assert.deepEqual(
        result.map((deal) => deal.blurb),
        lines
      );
      const logged = warnings.join("\n");
      assert.match(logged, /model=gemini-3\.5-flash-lite/);
      assert.match(logged, /status=503/);
      assert.match(logged, /retrying in 10000ms/);
      assert.doesNotMatch(logged, /test-gemini-key/);
    });
  });

  test("all 503s on the primary model then a fallback success", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const [deal] = sampleDeals(1);
      const fallbackLine = modelLine(deal).replace("Plain note", "Fallback note");
      const waits = [];
      const urls = [];
      setGeminiSleep(async (ms) => {
        waits.push(ms);
      });
      globalThis.fetch = async (url) => {
        urls.push(String(url));
        if (String(url) === modelUrl(PRIMARY_MODEL)) {
          return errorResponse(503, "UNAVAILABLE high demand");
        }
        assert.equal(String(url), modelUrl(FALLBACK_MODEL));
        return geminiReply([fallbackLine]);
      };

      const { result, lines: warnings } = await captureWarn(() => addBlurbs([deal]));
      assert.deepEqual(
        urls,
        [
          modelUrl(PRIMARY_MODEL),
          modelUrl(PRIMARY_MODEL),
          modelUrl(PRIMARY_MODEL),
          modelUrl(PRIMARY_MODEL),
          modelUrl(FALLBACK_MODEL),
        ]
      );
      assert.deepEqual(waits, [10_000, 30_000, 60_000]);
      assert.equal(result[0].blurb, fallbackLine);
      const logged = warnings.join("\n");
      assert.match(logged, /model=gemini-3\.5-flash-lite status=503/);
      assert.match(logged, /trying model=gemini-3\.1-flash-lite/);
      assert.match(logged, /model=gemini-3\.1-flash-lite succeeded/);
      assert.doesNotMatch(logged, /test-gemini-key/);
    });
  });

  test("when both models fail the template is published", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const deals = sampleDeals(2);
      const waits = [];
      const urls = [];
      setGeminiSleep(async (ms) => {
        waits.push(ms);
      });
      globalThis.fetch = async (url) => {
        urls.push(String(url));
        return errorResponse(503, "UNAVAILABLE");
      };

      const blurred = await addBlurbs(deals);
      assert.equal(urls.filter((url) => url === modelUrl(PRIMARY_MODEL)).length, 4);
      assert.equal(urls.filter((url) => url === modelUrl(FALLBACK_MODEL)).length, 2);
      assert.deepEqual(waits, [10_000, 30_000, 60_000, 10_000]);
      assert.ok(waits.reduce((sum, ms) => sum + ms, 0) < 5 * 60 * 1000);
      assert.deepEqual(
        blurred.map((deal) => deal.blurb),
        deals.map(templateBlurb)
      );
    });
  });

  test("400, 401, 403, and 404 are not retried", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const [deal] = sampleDeals(1);
      for (const status of [400, 401, 403, 404]) {
        const waits = [];
        const urls = [];
        setGeminiSleep(async (ms) => {
          waits.push(ms);
        });
        globalThis.fetch = async (url) => {
          urls.push(String(url));
          return errorResponse(status, `client error ${status}`);
        };
        const { result, lines: warnings } = await captureWarn(() => addBlurbs([deal]));
        assert.deepEqual(urls, [modelUrl(PRIMARY_MODEL), modelUrl(FALLBACK_MODEL)], `status ${status}`);
        assert.deepEqual(waits, [], `status ${status}`);
        assert.equal(result[0].blurb, templateBlurb(deal), `status ${status}`);
        const logged = warnings.join("\n");
        assert.match(logged, new RegExp(`model=gemini-3\\.5-flash-lite status=${status}`));
        assert.doesNotMatch(logged, /retrying in/);
        assert.doesNotMatch(logged, /test-gemini-key/);
      }
    });
  });

  test("Retry-After is honored and capped at 60s", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const [deal] = sampleDeals(1);
      const line = modelLine(deal);
      // random 0 would schedule 8s. A 5s header must win, not the schedule.
      setGeminiRandom(() => 0);

      let waits = [];
      setGeminiSleep(async (ms) => {
        waits.push(ms);
      });
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        if (calls === 1) return errorResponse(503, "UNAVAILABLE", { "retry-after": "5" });
        return geminiReply([line]);
      };
      let [blurred] = await addBlurbs([deal]);
      assert.equal(calls, 2);
      assert.deepEqual(waits, [5_000]);
      assert.equal(blurred.blurb, line);

      calls = 0;
      waits = [];
      globalThis.fetch = async () => {
        calls += 1;
        if (calls === 1) return errorResponse(503, "UNAVAILABLE", { "retry-after": "120" });
        return geminiReply([line]);
      };
      [blurred] = await addBlurbs([deal]);
      assert.equal(calls, 2);
      assert.deepEqual(waits, [60_000]);
      assert.equal(blurred.blurb, line);
    });
  });

  test("GEMINI_FALLBACK_MODEL selects the second model", async () => {
    await withEnv(
      { GEMINI_API_KEY: "test-gemini-key", GEMINI_FALLBACK_MODEL: "gemini-3.6-flash" },
      async () => {
        const [deal] = sampleDeals(1);
        const urls = [];
        globalThis.fetch = async (url) => {
          urls.push(String(url));
          if (urls.length < 5) return errorResponse(503, "UNAVAILABLE");
          return geminiReply([modelLine(deal)]);
        };
        const [blurred] = await addBlurbs([deal]);
        assert.equal(blurred.blurb, modelLine(deal));
        assert.equal(urls.filter((url) => url === modelUrl(PRIMARY_MODEL)).length, 4);
        assert.deepEqual(urls.slice(4), [modelUrl("gemini-3.6-flash")]);
      }
    );
  });

  test("an invented price or a store name in the model reply falls back", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const [deal] = sampleDeals(1);
      globalThis.fetch = async () => geminiReply([`Padfolio at Amazon for $5 today.`]);
      const [namedStore] = await addBlurbs([deal]);
      assert.equal(namedStore.blurb, templateBlurb(deal));

      globalThis.fetch = async () => geminiReply(["Padfolio today for $5.00."]);
      const [wrongPrice] = await addBlurbs([deal]);
      assert.equal(wrongPrice.blurb, templateBlurb(deal));
    });
  });

  test("a non-array reply falls back and an empty list makes no request", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        return geminiReply({ blurb: "not an array" });
      };
      // geminiReply JSON.stringifies the object into the text part, which
      // parses as an object rather than an array.
      const [deal] = await addBlurbs(sampleDeals(1));
      assert.equal(calls, 1);
      assert.equal(deal.blurb, templateBlurb(sampleDeals(1)[0]));

      const none = await addBlurbs([]);
      assert.deepEqual(none, []);
      assert.equal(calls, 1);
    });
  });

  test("template mode and the anthropic opt-in never share a call", async () => {
    await withEnv({ BLURB_PROVIDER: "template", GEMINI_API_KEY: "test-gemini-key" }, async () => {
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        throw new Error("should not be called");
      };
      const [source] = sampleDeals(1);
      const [deal] = await addBlurbs([source]);
      assert.equal(calls, 0);
      assert.equal(deal.blurb, templateBlurb(source));
    });

    await withEnv(
      {
        BLURB_PROVIDER: "anthropic",
        ANTHROPIC_API_KEY: "test-anthropic-key",
        GEMINI_API_KEY: "test-gemini-key",
      },
      async () => {
        assert.equal(blurbProvider(), "anthropic");
        const [deal] = sampleDeals(1);
        globalThis.fetch = async (url, init) => {
          const href = String(url);
          assert.equal(href, "https://api.anthropic.com/v1/messages");
          assert.equal(init.headers["x-api-key"], "test-anthropic-key");
          assert.equal(init.headers["x-goog-api-key"], undefined);
          return jsonResponse({
            stop_reason: "end_turn",
            content: [{ type: "text", text: JSON.stringify([modelLine(deal)]) }],
          });
        };
        const [blurred] = await addBlurbs([deal]);
        assert.equal(blurred.blurb, modelLine(deal));
      }
    );
  });
});
