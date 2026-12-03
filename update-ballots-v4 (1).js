/**
 * Voting App — automatic ballot updater (3 free AI agents)
 * ---------------------------------------------------------
 * Runs once a day in GitHub Actions (see .github/workflows/update-ballots.yml).
 * It never runs in the visitor's browser, so the API keys stay secret.
 *
 * Flow for each new bill:
 *   1. Fetch new bills (UK Parliament by default, US Congress optional)
 *   2. Agent 1 — Gemini Flash-Lite: plain-English summary
 *   3. Agent 2 — Groq (fallback: OpenRouter free model): fairness check
 *   4. Agent 3 — Gemini Flash: turns it into a "Should...?" ballot question
 *   5. Save to Firebase Realtime Database at /issues — the live site
 *      picks it up straight away, no Netlify re-upload needed.
 *      Each record also carries timeline fields (stage, stageHouse,
 *      originatingHouse, billType, sourceCountry, isAct) so the site can
 *      draw a bill-progress timeline on the ballot card.
 *
 * If one agent hits its free-tier limit, the next one takes over and
 * the run carries on. Bills already on the ballot are never duplicated.
 *
 * Secrets / env (set in GitHub: Settings > Secrets and variables > Actions):
 *   GEMINI_API_KEY          required — Google AI Studio, free tier
 *   GROQ_API_KEY            optional — console.groq.com, free tier
 *   OPENROUTER_API_KEY      optional — openrouter.ai, free models
 *   FIREBASE_DATABASE_URL   e.g. https://voting-app-5041a-default-rtdb.firebaseio.com
 *   FIREBASE_SERVICE_ACCOUNT  the whole service-account JSON, as one secret
 *   CONGRESS_API_KEY        only if BILL_SOURCE=us — api.congress.gov, free
 *
 * Optional settings (GitHub Variables, or env when running by hand):
 *   BILL_SOURCE       "uk" (default) or "us"
 *   MAX_BILLS_PER_RUN default 5 — keeps you well inside the free tiers
 *   DRY_RUN           "true" = print ballots, write nothing to Firebase
 */

"use strict";

const admin = require("firebase-admin");

// ---------- settings ----------
const CONFIG = {
  billSource: (process.env.BILL_SOURCE || "uk").toLowerCase(),
  maxBills: Math.max(1, parseInt(process.env.MAX_BILLS_PER_RUN || "5", 10) || 5),
  dryRun: String(process.env.DRY_RUN || "").toLowerCase() === "true",
  geminiSummaryModel: process.env.GEMINI_SUMMARY_MODEL || "gemini-3.5-flash-lite",
  geminiBallotModel: process.env.GEMINI_BALLOT_MODEL || "gemini-3.5-flash-lite",
  groqModel: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
  maxStageRefresh: Math.max(0, parseInt(process.env.MAX_STAGE_REFRESH || "60", 10) || 60),
  openRouterModel:
    process.env.OPENROUTER_MODEL || "openai/gpt-oss-120b:free",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url, options = {}, timeoutMs = 30000, retries = 2) {
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} from ${new URL(url).hostname}: ${text.slice(0, 200)}`);
        err.status = res.status;
        err.retryAfter = parseInt(res.headers.get("retry-after") || "", 10) || 0;
        throw err;
      }
      return data;
    } catch (e) {
      // Retry rate limits (429), server errors (5xx) and network/timeout errors.
      const retryable = !e.status || e.status === 429 || e.status >= 500;
      if (!retryable || attempt >= retries) throw e;
      const wait = Math.min((e.retryAfter || 0) * 1000 || 2000 * 2 ** attempt, 15000);
      console.log(`  (${e.message.slice(0, 80)} — retrying in ${Math.round(wait / 1000)}s)`);
      await sleep(wait);
    } finally {
      clearTimeout(timer);
    }
  }
}

// Pull a JSON object out of a model reply that may be wrapped in ``` fences.
function parseJsonLoose(text) {
  if (!text) return null;
  const cleaned = String(text).replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
}

// ---------- bill sources ----------
// Each bill is normalised to: { sourceId, title, text, url }
// sourceId is what stops the same bill becoming a ballot twice.

async function fetchUkBills(limit) {
  // UK Parliament Bills API — free, no key needed.
  const url =
    "https://bills-api.parliament.uk/api/v1/Bills" +
    `?SortOrder=DateUpdatedDescending&Take=${limit * 3}`;
  const data = await fetchJson(url);
  const items = (data && data.items) || [];
  return items
    .filter((b) => !b.billWithdrawn && !b.isDefeated) // dead bills make pointless ballots
    .map((b) => ({
      billId: b.billId,
      sourceId: `uk-${b.billId}`,
      title: b.shortTitle || b.longTitle || "",
      text: [b.longTitle, b.summary].filter(Boolean).join("\n\n"),
      url: b.billId
        ? `https://bills.parliament.uk/bills/${b.billId}`
        : "",
      // Bill-progress timeline fields, straight from the Bills API.
      // currentStage.description e.g. "Committee stage", .house e.g. "Commons".
      // billTypeId is a number only — the list endpoint gives no readable
      // label for it, so none is invented here.
      stage: (b.currentStage && b.currentStage.description) || "",
      stageHouse: (b.currentStage && b.currentStage.house) || "",
      originatingHouse: b.originatingHouse || "",
      billType: (typeof b.billTypeId === "number") ? b.billTypeId : null,
      isAct: !!b.isAct,
    }))
    .filter((b) => b.title);
}

// ---------- UK bill text enrichment ----------
// The list endpoint usually has no summary, only a vague long title. For bills
// we are actually about to process, look for richer text: the bill's own
// summary, then its Explanatory Notes (plain-ish English written by the
// Government). All of this is best-effort: any failure leaves the bill as-is.

async function fetchText(url, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

function htmlToText(html) {
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/&#?39;|&rsquo;|&lsquo;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

// Explanatory Notes open with a table of contents; the useful part starts at
// the overview/summary heading. Take up to maxChars from there.
function pickNotesBody(text, maxChars = 6000) {
  const re = /(overview of the bill|summary of the bill|purpose of the bill|introduction)/gi;
  let start = 0, m, hits = [];
  while ((m = re.exec(text))) hits.push(m.index);
  // The first hit is usually the contents list; prefer the second if there is one.
  if (hits.length > 1) start = hits[1];
  else if (hits.length === 1) start = hits[0];
  return text.slice(start, start + maxChars);
}

async function enrichUkBill(bill) {
  if (!bill.billId) return bill;
  const base = "https://bills-api.parliament.uk/api/v1";
  let text = bill.text || "";

  // 1. The bill's own detail record sometimes has a summary the list lacks.
  // It also carries the freshest stage info, so refresh the timeline fields.
  try {
    const detail = await fetchJson(`${base}/Bills/${bill.billId}`);
    const extra = detail && [detail.longTitle, detail.summary].filter(Boolean).join("\n\n");
    if (extra && extra.length > text.length) text = extra;
    if (detail && detail.currentStage) {
      bill = {
        ...bill,
        stage: detail.currentStage.description || bill.stage || "",
        stageHouse: detail.currentStage.house || bill.stageHouse || "",
      };
    }
    if (detail) {
      if (detail.originatingHouse) bill = { ...bill, originatingHouse: detail.originatingHouse };
      if (typeof detail.billTypeId === "number") bill = { ...bill, billType: detail.billTypeId };
      if (typeof detail.isAct === "boolean") bill = { ...bill, isAct: detail.isAct };
    }
  } catch (e) {
    console.log(`  (no bill detail: ${e.message.slice(0, 100)})`);
  }

  // 2. Explanatory Notes from the bill's publications, if it has any.
  try {
    const pubs = await fetchJson(`${base}/Bills/${bill.billId}/Publications`);
    const list = (pubs && pubs.publications) || [];
    let notesUrl = "";
    for (const pub of list) {
      const typeName = (pub.publicationType && pub.publicationType.name) || "";
      for (const link of pub.links || []) {
        const isNotes = /explanatory notes/i.test(link.title || "") || /explanatory notes/i.test(typeName);
        if (isNotes && /html/i.test(link.contentType || "") && link.url) {
          notesUrl = link.url;
          break;
        }
      }
      if (notesUrl) break;
    }
    if (notesUrl) {
      const body = pickNotesBody(htmlToText(await fetchText(notesUrl)));
      if (body.length > 200) {
        text = `${text}\n\nExplanatory Notes excerpt:\n${body}`;
        console.log(`  Found Explanatory Notes (${body.length} chars).`);
      }
    } else {
      console.log("  No Explanatory Notes published for this bill yet.");
    }
  } catch (e) {
    console.log(`  (could not fetch publications: ${e.message.slice(0, 100)})`);
  }

  return { ...bill, text };
}

async function fetchUsBills(limit) {
  // US Congress API — free, but needs a key from api.congress.gov.
  const key = process.env.CONGRESS_API_KEY;
  if (!key) {
    console.log("BILL_SOURCE=us but CONGRESS_API_KEY is not set — skipping.");
    return [];
  }
  const listUrl =
    `https://api.congress.gov/v3/bill?format=json&limit=${limit * 3}` +
    `&sort=updateDate+desc&api_key=${encodeURIComponent(key)}`;
  const list = await fetchJson(listUrl);
  const bills = (list && list.bills) || [];
  const out = [];
  for (const b of bills.slice(0, limit * 2)) {
    let text = b.title || "";
    try {
      const s = await fetchJson(
        `https://api.congress.gov/v3/bill/${b.congress}/${b.type.toLowerCase()}/${b.number}/summaries?format=json&api_key=${encodeURIComponent(key)}`
      );
      const summary = s && s.summaries && s.summaries[0] && s.summaries[0].text;
      if (summary) text = summary.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    } catch (e) {
      console.log(`  (no summary for ${b.type} ${b.number}: ${e.message})`);
    }
    out.push({
      sourceId: `us-${b.congress}-${b.type}-${b.number}`,
      title: b.title || `${b.type} ${b.number}`,
      text,
      url: b.url || "",
      stage: "",
      stageHouse: "",
      originatingHouse: "",
      billType: null,
      isAct: false,
    });
  }
  return out;
}

async function fetchNewBills(limit) {
  if (CONFIG.billSource === "us") return fetchUsBills(limit);
  return fetchUkBills(limit);
}

// ---------- Agent 1: Gemini Flash-Lite — plain-English summary ----------

async function callGemini(model, prompt) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("GEMINI_API_KEY is not set");
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent` +
    `?key=${encodeURIComponent(key)}`;
  const data = await fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.3, maxOutputTokens: 2048 },
    }),
  });
  const parts =
    data && data.candidates && data.candidates[0] &&
    data.candidates[0].content && data.candidates[0].content.parts;
  const text = parts ? parts.map((p) => p.text || "").join("").trim() : "";
  if (!text) throw new Error(`Gemini (${model}) returned no text`);
  return text;
}

async function summariseWithGroq(bill) {
  // Fallback summariser, used only if Gemini is rate-limited.
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error("GROQ_API_KEY is not set");
  const data = await fetchJson("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: CONFIG.groqModel,
      temperature: 0.3,
      max_tokens: 1500,
      messages: [
        {
          role: "user",
          content:
            "Summarise this proposed law in 2-3 short sentences of plain English " +
            "a neighbour would understand. No jargon, no opinion.\n\n" +
            `Title: ${bill.title}\n\n${bill.text.slice(0, 6000)}`,
        },
      ],
    }),
  });
  const text =
    data && data.choices && data.choices[0] &&
    data.choices[0].message && data.choices[0].message.content;
  if (!text) throw new Error("Groq returned no text");
  return String(text).trim();
}

async function agent1Summarise(bill) {
  try {
    return await callGemini(
      CONFIG.geminiSummaryModel,
      "Summarise this proposed law in 2-3 short sentences of plain English " +
        "a neighbour would understand. Say what would change, who it affects, " +
        "and who pays if that is clear. No jargon, no opinion, no bullet points. " +
        "Work from the title and text given — even a short long title is enough " +
        "to say in plain English what the law would do. Never ask the reader for " +
        "the text, and never say the text was not provided.\n\n" +
        `Title: ${bill.title}\n\n${bill.text.slice(0, 6000)}`
    );
  } catch (e) {
    console.log(`  Agent 1 (Gemini) failed: ${e.message} — trying Groq instead.`);
    return summariseWithGroq(bill);
  }
}

// ---------- Agent 2: Groq / OpenRouter — fairness + length check ----------

async function callOpenAiStyle(url, apiKey, model, prompt, extraHeaders = {}) {
  const data = await fetchJson(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...extraHeaders,
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 1500,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  const text =
    data && data.choices && data.choices[0] &&
    data.choices[0].message && data.choices[0].message.content;
  if (!text) throw new Error("model returned no text");
  return String(text);
}

async function agent2Check(bill, summary) {
  const prompt =
    "You are checking a ballot summary for fairness. Reply with ONLY a JSON " +
    'object like {"ok": true, "summary": "...", "reason": "..."}.\n' +
    "- ok: false if the summary is one-sided, loaded, misleading, has jargon, " +
    "or is longer than 3 sentences, or if it says the text was not provided " +
    "or asks the reader to provide/share details.\n" +
    "- If ok is false, rewrite it in the summary field: neutral, plain English, " +
    "2-3 short sentences. If ok is true, copy the summary back unchanged.\n\n" +
    `Bill title: ${bill.title}\nSummary to check:\n${summary}`;

  const attempts = [];
  if (process.env.GROQ_API_KEY) {
    attempts.push(() =>
      callOpenAiStyle(
        "https://api.groq.com/openai/v1/chat/completions",
        process.env.GROQ_API_KEY, CONFIG.groqModel, prompt
      )
    );
  }
  if (process.env.OPENROUTER_API_KEY) {
    attempts.push(() =>
      callOpenAiStyle(
        "https://openrouter.ai/api/v1/chat/completions",
        process.env.OPENROUTER_API_KEY, CONFIG.openRouterModel, prompt,
        { "X-Title": "Voting App Updater" }
      )
    );
  }
  if (attempts.length === 0) {
    console.log("  Agent 2 skipped — no GROQ_API_KEY or OPENROUTER_API_KEY set.");
    return summary;
  }
  for (const attempt of attempts) {
    try {
      const parsed = parseJsonLoose(await attempt());
      if (parsed && parsed.summary) {
        if (!parsed.ok) console.log(`  Agent 2 rewrote the summary: ${parsed.reason || "not fair/short enough"}`);
        return String(parsed.summary).trim();
      }
    } catch (e) {
      console.log(`  Agent 2 attempt failed: ${e.message} — trying the next agent.`);
    }
  }
  console.log("  Agent 2 unavailable — keeping Agent 1's summary as-is.");
  return summary;
}

// ---------- quality checks ----------

// A real refusal/placeholder is short and asks for text, or says none was given.
// Loose phrases like "no text" or "not provided" appear in perfectly good
// summaries, so only short replies matching refusal-shaped patterns count.
function looksLikePlaceholder(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  if (t.length > 400) return false; // real summaries are 2-3 short sentences
  return (
    /\b(please|kindly)\s+(provide|share|paste|send|supply)\b/i.test(t) ||
    /\b(text|details?|content|bill|summary)\b[^.]{0,40}\b(was|were|has been|have been)\s+not\s+(provided|included|supplied|attached)\b/i.test(t) ||
    /\b(i|i'm|i am)\s+(can't|cannot|am unable|unable|don't have|do not have)\b[^.]{0,60}\b(text|details|bill)\b/i.test(t)
  );
}

// Shorten at a word boundary, never mid-word.
function truncateAtWord(str, max) {
  if (str.length <= max) return str;
  const cut = str.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[\s,;:.-]+$/, "");
}

// Ballot titles are what voters actually see, so enforce the rules in code,
// not just in the prompt. Returns null if the title can't be made valid.
function cleanBallotTitle(raw) {
  let t = String(raw || "").replace(/\s+/g, " ").replace(/^["'\u201c]+|["'\u201d]+$/g, "").trim();
  if (!/^should\b/i.test(t)) return null;
  t = t.replace(/[?\s.]+$/, "");
  t = truncateAtWord(t, 139) + "?";
  return t.length >= 15 ? t : null;
}

// ---------- Agent 3: Gemini Flash — write the ballot question ----------

function fallbackBallot(bill, summary) {
  // Used only if Agent 3 is down or gives an invalid title: a plain, honest
  // ballot built from what we have.
  const t = (bill.title || "").trim().replace(/\s+/g, " ");
  const raw = /^should\b/i.test(t) ? t : `Should this proposed law go ahead: ${t}`;
  return { title: cleanBallotTitle(raw) || "Should this proposed law go ahead?", summary };
}

async function agent3WriteBallot(bill, summary) {
  try {
    const reply = await callGemini(
      CONFIG.geminiBallotModel,
      "Turn this proposed law into one ballot question for a public voting app. " +
        'Reply with ONLY a JSON object: {"title": "...", "summary": "..."}.\n' +
        '- title: one clear question starting with "Should", ending with "?", ' +
        "under 140 characters, no party names, no loaded words.\n" +
        "- summary: the plain-English summary below, lightly tidied, " +
        "2-3 short sentences max.\n\n" +
        `Bill title: ${bill.title}\nSummary:\n${summary}`
    );
    const parsed = parseJsonLoose(reply);
    const title = parsed && cleanBallotTitle(parsed.title);
    if (title) {
      return { title, summary: String(parsed.summary || summary).trim() };
    }
    throw new Error("Agent 3's reply was not valid JSON or its title was not a proper \"Should…?\" question");
  } catch (e) {
    console.log(`  Agent 3 (Gemini) failed: ${e.message} — using the fallback ballot.`);
    return fallbackBallot(bill, summary);
  }
}

// ---------- Firebase ----------

function initFirebase() {
  const databaseURL = process.env.FIREBASE_DATABASE_URL;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!databaseURL) throw new Error("FIREBASE_DATABASE_URL is not set");
  if (!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT is not set");
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(raw);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT is not valid JSON — paste the whole key file as one secret");
  }
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    databaseURL,
  });
  return admin.database();
}

// ---------- Stage refresh for ballots already on the site ----------
// A ballot is created once, but the bill keeps moving. Each run, re-fetch the
// current stage for UK ballots already in /issues and update ONLY the stage
// fields. No AI is called; titles, summaries and votes are never touched.
// Acts (isAct already true) are finished, so they are not re-checked.
async function refreshStages(db, existing) {
  const base = "https://bills-api.parliament.uk/api/v1";
  const rows = Object.entries(existing).filter(
    ([, i]) => i && /^uk-\d+$/.test(String(i.sourceId || "")) && !i.isAct
  );
  if (!rows.length || CONFIG.maxStageRefresh === 0) return { checked: 0, updated: 0, failed: 0 };

  // If there are more ballots than the per-run cap, rotate through them by day
  // so every ballot gets checked over a few days instead of the same first N.
  const day = Math.floor(Date.now() / 86400000);
  const start = rows.length > CONFIG.maxStageRefresh ? (day * CONFIG.maxStageRefresh) % rows.length : 0;
  const batch = [];
  for (let k = 0; k < Math.min(rows.length, CONFIG.maxStageRefresh); k++) {
    batch.push(rows[(start + k) % rows.length]);
  }

  let checked = 0, updated = 0, failed = 0;
  console.log(`\nRefreshing stage for ${batch.length} existing UK ballot(s)...`);
  for (const [key, issue] of batch) {
    const billId = String(issue.sourceId).slice(3);
    try {
      const detail = await fetchJson(`${base}/Bills/${billId}`);
      checked++;
      if (!detail) continue;
      const fresh = {};
      if (detail.currentStage) {
        fresh.stage = detail.currentStage.description || "";
        fresh.stageHouse = detail.currentStage.house || "";
      }
      if (typeof detail.originatingHouse === "string" && detail.originatingHouse) {
        fresh.originatingHouse = detail.originatingHouse;
      }
      if (typeof detail.isAct === "boolean") fresh.isAct = detail.isAct;

      // Write only what actually changed.
      const patch = {};
      for (const f of ["stage", "stageHouse", "originatingHouse", "isAct"]) {
        if (f in fresh && fresh[f] !== issue[f]) patch[f] = fresh[f];
      }
      if (Object.keys(patch).length) {
        if (CONFIG.dryRun) {
          console.log(`  DRY RUN would update ${issue.title}:`, JSON.stringify(patch));
        } else {
          await db.ref(`issues/${key}`).update(patch);
          console.log(`  Updated: ${issue.title} -> ${JSON.stringify(patch)}`);
        }
        updated++;
      }
    } catch (e) {
      failed++;
      console.log(`  (could not refresh ${issue.sourceId}: ${e.message.slice(0, 100)})`);
    }
    await sleep(300);
  }
  console.log(`Stage refresh: ${checked} checked, ${updated} changed, ${failed} failed.`);
  return { checked, updated, failed };
}

// ---------- main ----------

async function main() {
  console.log(
    `Voting App updater — source: ${CONFIG.billSource}, ` +
    `max new ballots: ${CONFIG.maxBills}` +
    (CONFIG.dryRun ? ", DRY RUN (nothing will be saved)" : "")
  );

  const db = CONFIG.dryRun ? null : initFirebase();

  // What is already on the ballot? Used to skip duplicates.
  let existing = {};
  if (db) {
    const snap = await db.ref("issues").once("value");
    existing = snap.val() || {};
  }
  const seenSourceIds = new Set(
    Object.values(existing).map((i) => i && i.sourceId).filter(Boolean)
  );
  const seenTitles = new Set(
    Object.values(existing).map((i) =>
      ((i && i.title) || "").toLowerCase().replace(/\s+/g, " ").trim()
    )
  );
  let nextSortKey =
    Math.max(0, ...Object.values(existing).map((i) => (i && i.sortKey) || 0)) + 100;

  const bills = await fetchNewBills(CONFIG.maxBills);
  console.log(`Fetched ${bills.length} recent bills.`);

  let added = 0;
  let skipped = 0;
  let errors = 0;
  for (let bill of bills) {
    if (added >= CONFIG.maxBills) break;
    if (seenSourceIds.has(bill.sourceId)) {
      console.log(`Skip (already a ballot): ${bill.title}`);
      continue;
    }
    console.log(`\nNew bill: ${bill.title}`);
    try {
      if (CONFIG.billSource === "uk") bill = await enrichUkBill(bill);
      const draft = await agent1Summarise(bill);
      // The UK Bills API often has no summary at all — only a vague long
      // title like "make provision about X". A ballot built from that is
      // useless ("Please provide the text..."), so skip the bill instead
      // of publishing a placeholder. The loop then tries the next bill.
      // The UK Bills API often has no summary — only a vague long title.
      // If the AI still couldn't write a real summary, skip the bill rather
      // than publish a placeholder; the loop moves on to the next one.
      if (looksLikePlaceholder(draft)) {
        console.log("  Skip — not enough bill detail to write a real summary.");
        skipped++;
        continue;
      }
      await sleep(500); // stay gentle on the free tiers
      const checked = await agent2Check(bill, draft);
      await sleep(500);
      const ballot = await agent3WriteBallot(bill, checked);
      if (looksLikePlaceholder(ballot.summary)) {
        console.log("  Skip — the summary came back as a placeholder, not a real summary.");
        skipped++;
        continue;
      }

      const titleKey = ballot.title.toLowerCase().replace(/\s+/g, " ").trim();
      if (seenTitles.has(titleKey)) {
        console.log("  Skip — a ballot with this question already exists.");
        continue;
      }

      const record = {
        title: ballot.title,
        summary: ballot.summary,
        sortKey: nextSortKey,
        source: CONFIG.billSource === "us" ? "US Congress" : "UK Parliament",
        sourceId: bill.sourceId,
        sourceUrl: bill.url || "",
        createdBy: "ai-updater",
        createdAt: Date.now(),
        // Bill-progress timeline (UK source only; empty for US / unknown).
        stage: bill.stage || "",
        stageHouse: bill.stageHouse || "",
        originatingHouse: bill.originatingHouse || "",
        billType: (typeof bill.billType === "number") ? bill.billType : null,
        sourceCountry: CONFIG.billSource === "us" ? "us" : "uk",
        isAct: !!bill.isAct,
      };
      nextSortKey += 100;

      if (CONFIG.dryRun) {
        console.log("  DRY RUN ballot:", JSON.stringify(record, null, 2));
      } else {
        await db.ref("issues").push(record);
        console.log(`  Added to the ballot: ${record.title}`);
      }
      seenSourceIds.add(bill.sourceId);
      seenTitles.add(titleKey);
      added++;
    } catch (e) {
      // One bad bill (or one agent out of free quota) must not stop the rest.
      errors++;
      console.log(`  Skipped this bill: ${e.message}`);
    }
  }

  console.log(`\nDone. ${added} new ballot(s) ${CONFIG.dryRun ? "printed" : "added"}.`);
  // Refresh stages on ballots that already exist. Failures here are logged but
  // never fail the run: the ballots are still correct, just a day behind.
  if (db && CONFIG.billSource === "uk") {
    try { await refreshStages(db, existing); }
    catch (e) { console.log(`Stage refresh skipped: ${e.message}`); }
  }
  if (db) await admin.app().delete();
  console.log(`Summary: ${added} added, ${skipped} skipped (thin detail), ${errors} errored.`);
  // Fail loudly if nothing worked, so GitHub emails you instead of showing a green tick.
  if (added === 0 && errors > 0) {
    throw new Error(`no ballots added and ${errors} bill(s) errored — check API keys and quotas`);
  }
}

main().catch((e) => {
  console.error(`Updater failed: ${e.message}`);
  process.exit(1);
});
