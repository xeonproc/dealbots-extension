import { config } from "./config.js";

// Free-tier Gemini Developer API. One generateContent call per daily run.
// No tools: grounding is not part of this model's free tier and must not
// be enabled. The key stays in a header so it is not written into the URL.
const GEMINI_API_ORIGIN = "https://generativelanguage.googleapis.com";

export function geminiApiKey() {
  return (process.env.GEMINI_API_KEY || "").trim();
}

export function geminiModel() {
  return (process.env.GEMINI_MODEL || "").trim() || config.geminiModel;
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

// Sends `prompt`, expects a raw JSON value back, and returns it parsed.
// Throws if there's no API key, the request fails (including 429), or the
// reply isn't valid JSON. Callers fall back; this function does not retry.
export async function callGeminiJSON(prompt, { maxOutputTokens = 2048 } = {}) {
  const apiKey = geminiApiKey();
  if (!apiKey) throw new Error("GEMINI_API_KEY not set");

  const model = geminiModel();
  const url = `${GEMINI_API_ORIGIN}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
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
    signal: AbortSignal.timeout(25_000),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Gemini API request failed: ${res.status} ${text}`);
  }

  const data = await res.json();
  const cleaned = stripCodeFence(textFromGemini(data));
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    const reason = data?.candidates?.[0]?.finishReason || "unknown";
    throw new Error(
      `Failed to parse Gemini's reply as JSON (finishReason: ${reason}, ` +
        `${cleaned.length} chars): ${err.message}\n---\n${cleaned}\n---`
    );
  }
}
