import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { addBlurbs, blurbProvider, templateBlurb } from "../src/rankWithClaude.js";

const feed = JSON.parse(readFileSync(new URL("../../extension/deals.json", import.meta.url), "utf8"));

const ENV_KEYS = [
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_WORKSPACE_ID",
  "BLURB_PROVIDER",
];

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

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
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
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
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
      assert.equal(blurred[0].blurb, "On sale at $7.99.");
      assert.equal(blurred[2].blurb, "Listed at $5.09.");
    });
  });

  test("gemini path sends one free-tier call and keeps an honest model blurb", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const deals = sampleDeals();
      const lines = deals.map(modelLine);
      let calls = 0;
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
        assert.match(products, /"currentPrice": 7\.99/);
        assert.match(products, /"priceClaim": "On sale"/);
        return geminiReply(lines);
      };

      const blurred = await addBlurbs(deals);
      assert.equal(calls, 1);
      assert.deepEqual(
        blurred.map((deal) => deal.blurb),
        lines
      );
      assert.equal(blurred[2].price, 5.09);
      assert.equal(blurred[2].currentPrice, 5.09);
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

  test("a rate limit or a thrown request publishes the template", async () => {
    const deals = sampleDeals(2);
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      let calls = 0;
      globalThis.fetch = async () => {
        calls += 1;
        return jsonResponse(
          { error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded" } },
          429
        );
      };
      const limited = await addBlurbs(deals);
      assert.equal(calls, 1);
      assert.deepEqual(
        limited.map((deal) => deal.blurb),
        deals.map(templateBlurb)
      );

      globalThis.fetch = async () => {
        calls += 1;
        throw new Error("network down");
      };
      const failed = await addBlurbs(deals);
      assert.equal(calls, 2);
      assert.deepEqual(
        failed.map((deal) => deal.blurb),
        deals.map(templateBlurb)
      );
    });
  });

  test("an invented price or a store name in the model reply falls back", async () => {
    await withEnv({ GEMINI_API_KEY: "test-gemini-key" }, async () => {
      const [deal] = sampleDeals(1);
      globalThis.fetch = async () => geminiReply([`Padfolio at Amazon for $5 today.`]);
      const [namedStore] = await addBlurbs([deal]);
      assert.equal(namedStore.blurb, templateBlurb(deal));

      globalThis.fetch = async () => geminiReply(["Padfolio today for $5.00."]);
      const [wrongPrice] = await addBlurbs([deal]);
      assert.equal(wrongPrice.blurb, "On sale at $7.99.");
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
      const [deal] = await addBlurbs(sampleDeals(1));
      assert.equal(calls, 0);
      assert.equal(deal.blurb, "On sale at $7.99.");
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
