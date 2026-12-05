/**
 * Voting App — automatic ballot updater (3 free AI agents)
 * ---------------------------------------------------------
 * Runs once a day in GitHub Actions (see .github/workflows/update-ballots.yml).
 * It never runs in the visitor's browser, so the API keys stay secret.
 *
 * v10 (2026-12-05): topic tags + constituency heatmap data.
 *   - Topic tags: every new ballot gets 1-2 tags from a fixed list,
 *     assigned by the same cheap Gemini model in Agent 3's call (see
 *     "Topic tags" below). Existing ballots get them from
 *     backfillTopicTags (up to MAX_TAG_BACKFILL per live run, oldest
 *     first, never overwriting). Tags are AI-suggested, not the
 *     parliament's own categories — the site says so.
 *   - Member votes: where a stage was decided by a recorded division,
 *     stageOutcomes entries also carry memberVotes (one entry per
 *     member who voted: name, vote, constituency), so the site can
 *     draw a constituency heatmap for that stage. Ireland: from the
 *     Oireachtas division record's member lists, mapped to
 *     constituencies via the members endpoint (Dáil divisions only —
 *     Senators have no constituency). UK: from the Commons votes API
 *     division detail record (Commons 2nd/3rd readings only — Lords
 *     divisions are a separate feed). Only saved when the division
 *     match is confident (the same strict matching as the tallies)
 *     and every voting member maps to a constituency; otherwise the
 *     stage keeps its tallies and simply has no map data.
 *
 * Flow for each new bill, for each source in the run:
 *   1. Fetch new bills — "both" (the default) runs Ireland first, then
 *      the UK, each with its own MAX_BILLS cap, so one country cannot
 *      starve the other. BILL_SOURCE=ie or uk runs just that country;
 *      us runs the US Congress feed. Ireland: all Government bills +
 *      Private Members' bills at stage 3+. UK: all Government bills +
 *      Private Members' bills past 2nd reading.
 *   1b. Ireland only — superseded check: is this bill's substance already
 *      law under an Act passed since it was introduced? A bill can still
 *      sit in the Oireachtas feed as "Current" long after its contents
 *      became law (e.g. a Private Member's bill adopted into a Government
 *      Act and never formally withdrawn). Such a bill is skipped, never
 *      saved. The check is fail-open: on any doubt or failure the bill
 *      is kept. See "Superseded-bill filter" below.
 *   2. Agent 1 — Gemini Flash-Lite: plain-English summary
 *   3. Agent 2 — Groq (fallback: OpenRouter free model): fairness check
 *   4. Agent 3 — Gemini Flash: turns it into a "Should...?" ballot question
 *   5. Save to Firebase Realtime Database at /issues — the live site
 *      picks it up straight away, no Netlify re-upload needed.
 *      Each record also carries timeline fields (stage, stageHouse,
 *      originatingHouse, billType, sourceCountry, isAct) so the site can
 *      draw a bill-progress timeline on the ballot card, plus detail/sponsor
 *      for the detail view and lastMovement/stale for the "no movement"
 *      flag (stale when the bill has not moved in over 12 months).
 *      New ballots also get plainDetail: the same legal long title rewritten
 *      into 3-4 short plain-English sentences by Gemini (Agent 1's model).
 *      The detail panel shows plainDetail; the legal text stays in the
 *      database for reference and as a fallback if plainDetail is empty.
 *      The stage refresh also saves stageOutcomes (see "Stage outcomes"
 *      below): one entry per stage the bill has reached, with the vote
 *      count when a recorded division decided the stage, so the site can
 *      show what happened when a timeline dot is tapped.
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
 *   BILL_SOURCE       "ie" (default when run by hand), "uk", "us", or
 *                     "both" (Ireland + UK in one run — the scheduled
 *                     GitHub run uses "both")
 *   MAX_BILLS_PER_RUN default 5 — per country, not per run: a "both"
 *                     run adds up to 5 new Irish AND up to 5 new UK
 *                     ballots. Keeps you well inside the free tiers
 *   DRY_RUN           "true" = print ballots, write nothing to Firebase
 *
 * Irish source — Houses of the Oireachtas Open Data API (api.oireachtas.ie,
 * free, no key). Bills list: GET /v1/legislation?bill_status=Current&limit=300.
 * Each result is { bill: {...} } with:
 *   billNo, billYear, shortTitleEn, longTitleEn (HTML), source
 *   ("Government" / "Private Member"), originHouse.showAs
 *   ("Dáil Éireann" / "Seanad Éireann"), status ("Current" / "Enacted" /
 *   "Withdrawn" / "Defeated" / "Lapsed"), act (null until enacted),
 *   lastUpdated, mostRecentStage.event { showAs ("Second Stage" etc.),
 *   progressStage, chamber.showAs }, stages[] (same shape).
 * progressStage runs 1-5 in the first House, then 6-9 in the second House
 * (6=Second Stage — First Stage is skipped in the second House, 7=Committee,
 * 8=Report, 9=Fifth/Final); 10 is "Cream List", a scheduling marker, not a
 * stage. A bill's public page is
 * https://www.oireachtas.ie/en/bills/bill/{billYear}/{billNo}/
 *
 * NOTE on dry-run: like v4, a dry run sets db=null, so it cannot read the
 * ballots already in Firebase — it re-prints live ballots as "new" and the
 * stage refresh never runs. A dry run proves the fetch, the ranking and the
 * AI calls; only a live run proves the refresh and the dedupe.
 */

"use strict";

const admin = require("firebase-admin");

// ---------- settings ----------
const CONFIG = {
  billSource: (process.env.BILL_SOURCE || "ie").toLowerCase(),
  maxBills: Math.max(1, parseInt(process.env.MAX_BILLS_PER_RUN || "5", 10) || 5),
  dryRun: String(process.env.DRY_RUN || "").toLowerCase() === "true",
  geminiSummaryModel: process.env.GEMINI_SUMMARY_MODEL || "gemini-3.5-flash-lite",
  geminiBallotModel: process.env.GEMINI_BALLOT_MODEL || "gemini-3.5-flash-lite",
  groqModel: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
  maxStageRefresh: Math.max(0, parseInt(process.env.MAX_STAGE_REFRESH || "60", 10) || 60),
  // Plain-English detail backfill: how many existing ballots get a
  // plainDetail written per live run (10 keeps one run well inside the
  // free tier; the queue works through the rest over following days).
  maxPlainBackfill: Math.max(0, parseInt(process.env.MAX_PLAIN_BACKFILL || "10", 10) || 10),
  // Topic-tag backfill: how many existing ballots get topicTags written
  // per live run (same shape as the plainDetail backfill — 10 cheap
  // Gemini calls per run, oldest first, never overwriting).
  maxTagBackfill: Math.max(0, parseInt(process.env.MAX_TAG_BACKFILL || "10", 10) || 10),
  openRouterModel:
    process.env.OPENROUTER_MODEL || "openai/gpt-oss-120b:free",
};

// Which bill sources does this run cover? "both" = Ireland + UK in one
// run (Ireland first, then the UK), each with its own MAX_BILLS cap.
// An unknown value throws here, before any fetching, so a typo in
// BILL_SOURCE fails loudly instead of silently adding nothing.
function resolveSources(value) {
  const v = String(value || "").trim().toLowerCase();
  if (v === "both") return ["ie", "uk"];
  if (v === "ie" || v === "uk" || v === "us") return [v];
  throw new Error(`unknown BILL_SOURCE "${value}" — use "ie", "uk", "us" or "both" (Ireland + UK)`);
}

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
  // limit is ignored on purpose: the whole live set is fetched and
  // ranked, and the main loop takes the first maxBills not already on
  // the ballot — the same shape as the Irish fetch.
  // UK Parliament Bills API — free, no key needed.
  // The whole live set for the current session (40) is fetched, not just
  // the most recently updated handful: a Private Member's bill that passed
  // 2nd reading months ago is still a ballot, and recency-only fetching
  // would miss it. Session 40 is the current session at the time of
  // writing; if a new session starts, update the number (same class of
  // hardcoded cutoff as the Irish billYear >= 2025 rule).
  // Scope — all Government bills (billTypeId 1) PLUS Private Members'
  // bills past 2nd reading (currentStage not "1st reading" / "2nd
  // reading"): 22 Government + 20 Private Members' at the time of
  // writing. The 160+ Private Members' bills stuck at 2nd reading are
  // excluded before ranking, the same way Irish Private Members' bills
  // below stage 3 are. Acts, withdrawn and defeated bills are excluded.
  const items = [];
  let skip = 0;
  for (;;) {
    const data = await fetchJson(
      "https://bills-api.parliament.uk/api/v1/Bills" +
      `?Session=40&Skip=${skip}&Take=100`
    );
    const batch = (data && data.items) || [];
    items.push(...batch);
    if (batch.length < 100) break;
    skip += 100;
  }
  const pastSecondReading = (b) => {
    const s = ((b.currentStage || {}).description || "").toLowerCase();
    return s && s !== "1st reading" && s !== "2nd reading";
  };
  const out = items
    .filter((b) => !b.billWithdrawn && !b.isDefeated && !b.isAct) // dead / finished bills make pointless ballots
    .filter((b) => b.billTypeId === 1 ||
      ([2, 5, 7, 8].includes(b.billTypeId) && pastSecondReading(b)))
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
      // Detail view: the full long title, plain text. No sponsor in the
      // list endpoint — enrichUkBill fills it from the bill detail record.
      detail: b.longTitle || "",
      sponsor: "",
      // "No movement" stale flag, from the Bills API's lastUpdate.
      ...ukLastMovement(b),
      // Ranking fields only — not saved to Firebase.
      _isGov: b.billTypeId === 1,
      _stageRank: ukStageRank(b),
      _updated: b.lastUpdate || "",
    }))
    .filter((b) => b.title);
  out.sort((a, c) =>
    (c._isGov - a._isGov) ||
    (c._stageRank - a._stageRank) ||
    (new Date(c._updated) - new Date(a._updated)) ||
    (a.sourceId < c.sourceId ? -1 : a.sourceId > c.sourceId ? 1 : 0));
  console.log(
    `  UK live set: ${out.filter((b) => b._isGov).length} Government bills, ` +
    `${out.filter((b) => !b._isGov).length} Private Members' bills past 2nd reading ` +
    `(Private Members' bills at 1st/2nd reading excluded), ranked Government first, then furthest along, then most recently updated.`
  );
  return out;
}

// How far along is a UK bill? 0 = 1st reading, 1 = 2nd reading,
// 2 = Committee, 3 = Report, 4 = 3rd reading, 5 = consideration of
// amendments, 6 = Royal Assent. A stage in the second House counts as
// further along than the same stage in the first House (+5). -1 when the
// stage cannot be recognised. Ranking only — never saved to Firebase.
function ukStageRank(bill) {
  const s = String(((bill.currentStage || {}).description) || "").toLowerCase();
  let rank = -1;
  if (/royal assent/.test(s)) rank = 6;
  else if (/consideration/.test(s)) rank = 5;
  else if (/3rd reading/.test(s)) rank = 4;
  else if (/report/.test(s)) rank = 3;
  else if (/committee/.test(s)) rank = 2;
  else if (/2nd reading/.test(s)) rank = 1;
  else if (/1st reading/.test(s)) rank = 0;
  if (rank >= 0) {
    const stageH = String(((bill.currentStage || {}).house) || "").toLowerCase();
    const originH = String(bill.originatingHouse || "").toLowerCase();
    if (stageH && originH && stageH !== originH) rank += 5;
  }
  return rank;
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
      if (detail.longTitle) bill = { ...bill, detail: detail.longTitle };
      if (detail.originatingHouse) bill = { ...bill, originatingHouse: detail.originatingHouse };
      if (typeof detail.billTypeId === "number") bill = { ...bill, billType: detail.billTypeId };
      if (typeof detail.isAct === "boolean") bill = { ...bill, isAct: detail.isAct };
      // The detail record carries the sponsor the list endpoint lacks.
      const sp = ukSponsorName(detail);
      if (sp) bill = { ...bill, sponsor: sp };
      // Freshest last-movement date for the stale flag.
      if (detail.lastUpdate) bill = { ...bill, ...ukLastMovement(detail) };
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

// ---------- Irish bills (Oireachtas) ----------
// "Live" means: status "Current" AND billYear >= 2025 (the 34th Dail, which
// first sat in January 2025). The API still lists some pre-2025 bills as
// "Current" even though they lapsed when the 33rd Dail was dissolved, so the
// year cutoff is what keeps the set genuinely live. That set is small
// (138 bills at the time of writing: 20 Government, 118 Private Member),
// so we fetch ALL of them in one call instead of only the most recently
// updated handful.
//
// Government bills (all of them) PLUS Private Members' bills that have
// actually progressed: progressStage 3 or higher (stage 3 = Committee Stage
// in the first House; 6-9 = the second House). Private Members' bills below
// stage 3 are filtered out before ranking — 106 of the 118 sit at stage 2
// and most will never move, so including them would flood the ballot.
// A stage-3+ rule is self-maintaining: a new Private Member's bill only
// appears on the ballot when it actually progresses to stage 3.
// Selection is NOT recency-only. Bills are ranked:
//   1. furthest along (progressStage — see header note),
//   2. then most recently updated (lastUpdated, newest first),
//   3. then sourceId, so ties are stable from run to run.
// The main loop takes the first 5 not already on the ballot, so the queue
// works through the ranked list a few at a time, day by day.
function ieHouseName(showAs) {
  const s = String(showAs || "").toLowerCase();
  if (s.includes("seanad")) return "Seanad";
  if (s.includes("dáil") || s.includes("dail")) return "Dáil";
  return String(showAs || "");
}

// The bill's real current stage. mostRecentStage is normally it — except
// "Cream List" (progressStage 10), which is a scheduling marker, not a
// stage; then fall back to the furthest real stage in stages[].
function ieCurrentStage(bill) {
  const pick = (e) => ({
    showAs: (e && e.showAs) || "",
    prog: Number((e && e.progressStage) || 0) || 0,
    chamber: ((e && e.chamber) || {}).showAs || "",
  });
  const ev = ((bill || {}).mostRecentStage || {}).event || {};
  if (ev.showAs && Number(ev.progressStage) !== 10) return pick(ev);
  let best = null;
  for (const st of bill.stages || []) {
    const e = (st || {}).event || {};
    const pr = Number(e.progressStage) || 0;
    if (pr >= 1 && pr <= 9 && (!best || pr > best.prog)) best = pick(e);
  }
  return best || { showAs: "", prog: 0, chamber: "" };
}

// Which House is the bill in right now? Normally the event's chamber says so,
// but committee stages can name a committee ("Select Committee on ...") instead
// of a House. Then use progressStage: 1-5 = the House it started in, 6-9 = the
// other House (see header note). Returns "" if it can't tell.
function ieStageHouse(cs, originHouseShowAs) {
  const named = ieHouseName(cs.chamber);
  if (named === "Dáil" || named === "Seanad") return named;
  const origin = ieHouseName(originHouseShowAs);
  if (origin !== "Dáil" && origin !== "Seanad") return "";
  if (cs.prog >= 6 && cs.prog <= 9) return origin === "Dáil" ? "Seanad" : "Dáil";
  if (cs.prog >= 1 && cs.prog <= 5) return origin;
  return "";
}

function ieSponsorName(bill) {
  for (const s of bill.sponsors || []) {
    const sp = (s || {}).sponsor || {};
    const name = ((sp.as || {}).showAs) || ((sp.by || {}).showAs) || "";
    if (name) return name;
  }
  return "";
}

// UK sponsor: the Bills list endpoint carries no sponsor, but the bill
// detail endpoint does — detail.sponsors[0].member.name (e.g. "Angela
// Rayner" for the Government Building Safety bill, "Sarah Dyke" for the
// Private Member's Abattoir Services bill; verified live 2026-12-04).
// Organisation-only sponsors fall back to the organisation name.
function ukSponsorName(detail) {
  for (const s of (detail && detail.sponsors) || []) {
    const name = ((s || {}).member || {}).name || ((s || {}).organisation || {}).name || "";
    if (name) return name;
  }
  return "";
}

// ---------- "No movement" stale flag ----------
// A bill whose last movement is more than 12 months before the run date is
// flagged stale, so a ballot that looks live but has been parked for a year
// (e.g. a Private Member's bill whose contents became law under another
// bill, but which was never formally withdrawn) stands out on the site.
// lastMovement is an ISO date (YYYY-MM-DD); stale is a boolean. The site
// prints "No movement since <lastMovement>" for stale ballots only.
function staleFor(dateStr, now) {
  if (!dateStr) return { lastMovement: "", stale: false };
  const d = new Date(dateStr.length <= 10 ? dateStr + "T00:00:00Z" : dateStr);
  if (isNaN(d)) return { lastMovement: "", stale: false };
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  return { lastMovement: d.toISOString().slice(0, 10), stale: d < cutoff };
}

// Irish last movement: the LATEST of every activity date the feed carries:
// (a) all stage dates, not just the current stage's start, (b) lastUpdated,
// (c) the latest debate date, (d) the latest amendment-list date, (e) the
// latest bill-version date. The old code only looked at the current stage's
// start date, so a bill that sat in Committee Stage for a year while debates
// and amendments happened was wrongly flagged stale — e.g. Health
// (Amendment) 2025-46: stage started 2025-07-16, but it had an amendment
// list 2026-06-16, a Committee debate 2026-06-17, a new version 2026-06-18
// and lastUpdated 2026-06-29. Returns an ISO date (YYYY-MM-DD) or "".
function ieLastMovement(bill) {
  const b = bill || {};
  const dates = [];
  const add = (v) => { if (typeof v === "string" && v) dates.push(v.slice(0, 10)); };
  // (a) every stage date, including the current stage's.
  for (const s of (b.stages || [])) {
    for (const e of (((s || {}).event || {}).dates || [])) add(e && e.date);
  }
  for (const e of (((b.mostRecentStage || {}).event || {}).dates || [])) add(e && e.date);
  // (b) the feed's own last-update timestamp.
  add(b.lastUpdated);
  // (c) latest debate.
  for (const d of (b.debates || [])) add(d && d.date);
  // (d) latest amendment list.
  for (const a of (b.amendmentLists || [])) add(a && a.amendmentList && a.amendmentList.date);
  // (e) latest bill version.
  for (const v of (b.versions || [])) add(v && v.version && v.version.date);
  let latest = "";
  for (const d of dates) if (d && (!latest || d > latest)) latest = d;
  return latest;
}

// UK last movement: the Bills API's lastUpdate timestamp. (The field is
// called lastUpdate, not dateUpdated — there is no dateUpdated field.)
function ukLastMovement(bill) {
  return staleFor((bill && bill.lastUpdate) || "", new Date());
}

async function fetchIrishBills() {
  // One call returns the whole Current set (286 at the time of writing).
  const data = await fetchJson(
    "https://api.oireachtas.ie/v1/legislation?bill_status=Current&limit=300"
  );
  const items = ((data && data.results) || []).map((r) => r && r.bill).filter(Boolean);
  const out = items
    .filter((b) => b.status === "Current" && Number(b.billYear) >= 2025)
    .map((b) => {
      const cs = ieCurrentStage(b);
      const sponsor = ieSponsorName(b);
      const text = [htmlToText(b.longTitleEn), sponsor ? `Sponsor: ${sponsor}.` : ""]
        .filter(Boolean).join("\n\n");
      return {
        sourceId: `ie-${b.billYear}-${b.billNo}`,
        title: (b.shortTitleEn || htmlToText(b.longTitleEn)).trim(),
        text,
        url: `https://www.oireachtas.ie/en/bills/bill/${b.billYear}/${b.billNo}/`,
        stage: cs.showAs,
        stageHouse: ieStageHouse(cs, (b.originHouse || {}).showAs),
        originatingHouse: ieHouseName((b.originHouse || {}).showAs),
        // Site BILL_TYPES keys: "government" (no flag) / "private-member"
        // (flagged like a UK Private Members' Bill). NOT the UK numeric ids.
        billType: b.source === "Government" ? "government" : "private-member",
        isAct: b.status === "Enacted" || !!b.act,
        // Detail view: the full long title, plain text, and the sponsor name.
        detail: htmlToText(b.longTitleEn),
        sponsor: sponsor,
        // "No movement" stale flag, from the latest of all activity dates
        // the feed carries (stage dates, lastUpdated, debates, amendment
        // lists, versions) — see ieLastMovement.
        ...staleFor(ieLastMovement(b), new Date()),
        // Ranking fields only — not saved to Firebase.
        _isGov: b.source === "Government",
        _prog: cs.prog,
        _updated: b.lastUpdated || "",
        // Earliest activity date — when the bill was introduced. The
        // superseded check only looks at Acts signed after this date.
        _introduced: ieIntroducedDate(b),
      };
    })
    // All Government bills, plus Private Members' bills at stage 3 or higher.
    // (The stage is computed in the map above, so the filter goes after it.)
    .filter((b) => b._isGov || b._prog >= 3)
    .filter((b) => b.title && !b.isAct);
  out.sort((a, c) =>
    (c._isGov - a._isGov) ||
    (c._prog - a._prog) ||
    (new Date(c._updated) - new Date(a._updated)) ||
    (a.sourceId < c.sourceId ? -1 : a.sourceId > c.sourceId ? 1 : 0));
  console.log(
    `  Irish live set: ${out.filter((b) => b._isGov).length} Government bills, ` +
    `${out.filter((b) => !b._isGov).length} Private Members' bills at stage 3+ ` +
    `(Private Members' bills below stage 3 excluded), ranked Government first, then furthest along, then most recently updated.`
  );
  return out;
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
      detail: "",
      sponsor: "",
      // US ballots have no movement data in this app.
      lastMovement: "",
      stale: false,
    });
  }
  return out;
}

async function fetchNewBills(limit, source) {
  if (source === "us") return fetchUsBills(limit);
  if (source === "ie") return fetchIrishBills();
  return fetchUkBills(limit);
}

// ---------- Superseded-bill filter (Ireland only) ----------
// A bill can still sit in the Oireachtas feed as "Current" long after its
// contents became law: the Government takes a Private Member's idea into
// its own Act, and the original bill is never formally withdrawn, so the
// feed never flips it to Enacted/Withdrawn. Example: a Private Member's
// bill on sex for rent — its contents became law in the Criminal Law,
// Civil Law and Defence (Miscellaneous Provisions) Act 2026 (signed
// 2026-07-23, offences in force 2026-09-01), yet the feed still lists the
// bill as Current at Committee Stage.
// The stale flag surfaced it (no movement since 2025-04-15) but cannot
// remove it, so this check runs BEFORE a new ballot is saved.
//
// How it works, for each candidate bill that passed the existing filters
// and dedupe:
//   1. One call per run fetches the Acts enacted since the earliest
//      candidate was introduced (bill_status=Enacted, newest first,
//      paged while the oldest Act on the page is still newer than the
//      cutoff). The list is cached and shared by all candidates.
//   2. A cheap keyword-overlap pre-check: the candidate's distinctive
//      words (from its short + long title) are matched against each
//      Act's short + long title. An Act needs at least 3 shared words
//      to count as plausible. This is only a filter for which Acts the
//      AI sees — it never skips a bill on its own. Title matching alone
//      would NOT catch the sex-for-rent case: the absorbing Act is an
//      omnibus whose short title never mentions sex for rent; the match
//      is in its long title ("offences relating to accommodation
//      offered in exchange for sexual activity").
//   3. If any Act is plausible, the cheap Gemini model already used in
//      this file judges it: candidate title + long title against each
//      plausible Act (short title, year, Act number, signed date, and
//      the relevant excerpt of its long title). It answers yes ONLY if
//      the Act already makes the SAME change the bill proposes.
//   4. Fail-open, always: no plausible Act, an unclear or failed AI
//      call, or any error means the bill is KEPT. The filter can only
//      skip a bill on a clear yes. It never touches existing ballots,
//      votes, or the stage refresh.
// UK/US bills skip this check: UK Government bills are far less prone
// to being absorbed this way, and the check is built on the Oireachtas
// feed. (The same shape could be reused for the UK if needed — the UK
// Bills API has no single "enacted Acts" list, so it is not trivial.)

const SUPERSEDED_MIN_HITS = 3; // shared distinctive words for an Act to be plausible
const SUPERSEDED_MAX_ACTS = 5; // most plausible Acts sent to the AI per bill

const SUPERSEDED_STOPWORDS = new Set(
  ("a an the to of for and or in on at by with from as is are was were be been " +
   "being it its this that these those which who whom shall will would may " +
   "must can could should have has had do does did not no nor but if then " +
   "than so such other another any all each every both either neither one " +
   "two first second new existing under over between through during before " +
   "after against without within upon per via etc bill act provide provides " +
   "provided provision provisions amend amends amended amendment amendments " +
   "section sections purpose purposes relating relation certain various " +
   "general related matters matter entitled").split(" ")
);

// Distinctive words of a title: lowercased, stopwords and short words out.
function supersededWords(text) {
  const out = new Set();
  for (const w of String(text || "").toLowerCase().match(/[a-z][a-z\-']{2,}/g) || []) {
    const clean = w.replace(/^[-']+|[-']+$/g, "");
    if (clean.length >= 3 && !SUPERSEDED_STOPWORDS.has(clean)) out.add(clean);
  }
  return out;
}

// Prefix/stem-ish match: "sex" matches "sexual", "advertise" matches
// "advertising". Either word being a prefix of the other counts.
function supersededWordHit(kw, word) {
  if (kw === word) return true;
  if (kw.length >= 3 && word.startsWith(kw)) return true;
  if (word.length >= 3 && kw.startsWith(word)) return true;
  return false;
}

// When the bill was introduced: the earliest date in its stages, its
// most-recent-stage dates, or its events (e.g. "Published"). "" if none.
function ieIntroducedDate(bill) {
  const dates = [];
  const add = (v) => { if (typeof v === "string" && v) dates.push(v.slice(0, 10)); };
  for (const st of (bill.stages || [])) {
    for (const e of (((st || {}).event || {}).dates || [])) add(e && e.date);
  }
  for (const e of (((bill.mostRecentStage || {}).event || {}).dates || [])) add(e && e.date);
  for (const ev of (bill.events || [])) {
    for (const e of (((ev || {}).event || {}).dates || [])) add(e && e.date);
  }
  let earliest = "";
  for (const d of dates) if (d && (!earliest || d < earliest)) earliest = d;
  return earliest;
}

// One call per run (paged if needed): every Act signed on/after `since`.
// The Enacted list comes back newest first, so paging stops as soon as a
// page's oldest Act is older than the cutoff. Returns
// [{ title, year, actNo, dateSigned, text }] with text = the Act's long
// title in plain text. Throws on fetch failure — the caller treats that
// as "check unavailable" and keeps every bill (fail-open).
async function fetchEnactedActsIe(since) {
  const acts = [];
  let offset = 0;
  for (let page = 0; page < 3; page++) {
    const data = await fetchJson(
      `https://api.oireachtas.ie/v1/legislation?bill_status=Enacted&limit=300&offset=${offset}`
    );
    const items = ((data && data.results) || []).map((r) => r && r.bill).filter(Boolean);
    if (!items.length) break;
    for (const b of items) {
      const signed = (b.act && b.act.dateSigned) || "";
      if (signed && signed >= since) {
        acts.push({
          title: b.shortTitleEn || "",
          year: b.billYear,
          actNo: (b.act && b.act.actNo) || "",
          dateSigned: signed,
          text: htmlToText(b.longTitleEn),
        });
      }
    }
    offset += items.length;
    const oldest = items[items.length - 1];
    const oldestSigned = (oldest.act && oldest.act.dateSigned) || "";
    if (items.length < 300 || (oldestSigned && oldestSigned < since)) break;
  }
  console.log(`  Enacted Acts since ${since}: ${acts.length} (for the superseded check).`);
  return acts;
}

// The relevant slice of an Act's long title: a window around the first
// matched keyword, so the AI sees the clause that overlaps, not the whole
// omnibus long title. Falls back to the start of the text.
function actExcerpt(text, hitWords, maxChars = 500) {
  const lower = String(text || "").toLowerCase();
  let at = -1;
  for (const w of hitWords) {
    const i = lower.indexOf(w);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) return String(text || "").slice(0, maxChars);
  const start = Math.max(0, at - 200);
  const end = Math.min(text.length, start + maxChars);
  let out = text.slice(start, end).trim();
  if (start > 0) out = "\u2026" + out;
  if (end < text.length) out = out + "\u2026";
  return out;
}

// Which enacted Acts plausibly cover this bill? Each Act needs at least
// SUPERSEDED_MIN_HITS of the bill's distinctive words in its titles.
// Returns up to SUPERSEDED_MAX_ACTS entries, best match first, each with
// the Act, the shared words, and a relevant excerpt of its long title.
function plausibleActsFor(bill, acts) {
  const candWords = supersededWords(
    (bill.title || "") + "\n" + (bill.detail || bill.text || "")
  );
  if (!candWords.size || !acts.length) return [];
  const scored = [];
  for (const act of acts) {
    const actWords = supersededWords((act.title || "") + "\n" + (act.text || ""));
    const hits = [...candWords].filter((kw) => {
      for (const w of actWords) if (supersededWordHit(kw, w)) return true;
      return false;
    });
    if (hits.length >= SUPERSEDED_MIN_HITS) {
      scored.push({ act, hits, count: hits.length });
    }
  }
  scored.sort((a, b) => (b.count - a.count) || (a.act.dateSigned < b.act.dateSigned ? 1 : -1));
  return scored.slice(0, SUPERSEDED_MAX_ACTS).map((s) => ({
    act: s.act,
    hits: s.hits,
    excerpt: actExcerpt(s.act.text, s.hits),
  }));
}

// The superseded judgement itself. Returns
// { superseded: boolean, act: string, reason: string }.
// Fail-open: no plausible Act, an unclear/failed AI call, or any error
// returns superseded: false — the bill is kept.
async function checkSupersededIe(bill, acts) {
  const plausible = plausibleActsFor(bill, acts);
  if (!plausible.length) {
    return { superseded: false, act: "", reason: "no enacted Act shares enough wording" };
  }
  const actsBlock = plausible.map((p) =>
    `- ${p.act.title} (${p.act.year}, Act No. ${p.act.actNo}, signed ${p.act.dateSigned})\n` +
    `  Relevant part: "${p.excerpt}"`
  ).join("\n");
  const prompt =
    "You are checking whether a proposed bill is already law. Reply with ONLY a JSON " +
    'object like {"superseded": true, "act": "...", "reason": "..."}.\n' +
    "- superseded: true ONLY if one of the Acts listed below already makes the SAME " +
    "change this bill proposes — the same subject matter AND the same effect " +
    "(for example, the bill would ban X and the Act already bans X). " +
    'Name that Act in "act".\n' +
    "- Answer false if the Act only touches the same broad topic, covers a " +
    "different aspect, or would leave this bill's change still to be made.\n" +
    "- If in doubt, answer false. Never guess.\n" +
    "- reason: one short sentence.\n\n" +
    "Bill:\n" +
    `Title: ${bill.title}\n` +
    `What it would do: ${(bill.detail || bill.text || "").slice(0, 1500)}\n\n` +
    "Acts already in force (signed after this bill was introduced):\n" +
    actsBlock;
  try {
    const parsed = parseJsonLoose(await callGemini(CONFIG.geminiSummaryModel, prompt));
    if (parsed && parsed.superseded === true && parsed.act) {
      return {
        superseded: true,
        act: String(parsed.act),
        reason: String(parsed.reason || ""),
      };
    }
    return { superseded: false, act: "", reason: "AI check: not superseded" };
  } catch (e) {
    console.log(`  (superseded check failed for ${bill.sourceId}: ${e.message} — keeping the bill)`);
    return { superseded: false, act: "", reason: "check failed, kept" };
  }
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
  return { title: cleanBallotTitle(raw) || "Should this proposed law go ahead?", summary, topics: [] };
}

async function agent3WriteBallot(bill, summary) {
  try {
    const reply = await callGemini(
      CONFIG.geminiBallotModel,
      "Turn this proposed law into one ballot question for a public voting app. " +
        'Reply with ONLY a JSON object: {"title": "...", "summary": "...", "topics": ["...", "..."]}.\n' +
        '- title: one clear question starting with "Should", ending with "?", ' +
        "under 140 characters, no party names, no loaded words.\n" +
        "- summary: the plain-English summary below, lightly tidied, " +
        "2-3 short sentences max.\n" +
        "- topics: 1 or 2 topics from this list ONLY — Health, Housing, " +
        "Money & Tax, Justice & Crime, Environment, Education, Transport, " +
        "Work & Welfare, Immigration, Defence, Media & Culture, Other. " +
        "Pick 2 only when the bill is clearly about two of them; use " +
        '"Other" only when none of the others fits. Never invent a topic.\n\n' +
        `Bill title: ${bill.title}\nSummary:\n${summary}`
    );
    const parsed = parseJsonLoose(reply);
    const title = parsed && cleanBallotTitle(parsed.title);
    if (title) {
      return {
        title,
        summary: String(parsed.summary || summary).trim(),
        topics: validateTopicTags(parsed.topics),
      };
    }
    throw new Error("Agent 3's reply was not valid JSON or its title was not a proper \"Should…?\" question");
  } catch (e) {
    console.log(`  Agent 3 (Gemini) failed: ${e.message} — using the fallback ballot.`);
    return fallbackBallot(bill, summary);
  }
}

// ---------- Plain-English detail (shown in the detail panel) ----------
// The legal long title is unreadable in the panel (long, full of
// cross-references, run-on sentences), and the panel already links to the
// official bill page, so the legal text is redundant there. This rewrites
// it into 3-4 short plain-English sentences with the cheap Gemini model
// already used for summaries — no new model, no new key.
// Fail-open: any failure, placeholder, or legal-looking reply returns ""
// and the ballot is saved without plainDetail; the site then falls back
// to the legal detail text.
const PLAIN_DETAIL_PROMPT =
  "Rewrite what this proposed law would do in 3 or 4 short, plain-English " +
  "sentences a neighbour would understand. Say what would change and who it " +
  "affects, and what that means in everyday life ONLY where the text below says " +
  "or clearly implies it.\n" +
  "- Use only facts in the text below. Never invent effects, costs, dates or " +
  "numbers. If something is not stated, leave it out, and never write that " +
  "something is \"not specified\" or \"unclear\".\n" +
  "- Use short sentences. No run-on sentences, no commas piled up in one " +
  "long sentence.\n" +
  "- No legal references at all: no section numbers, no article numbers, " +
  'no "Act of" years, no cross-references to other laws, no "as defined ' +
  'in", "under section", or "pursuant to". If the long title names another law, ' +
  "just describe what would change in plain words instead of naming it.\n" +
  "- No jargon, no opinion, no bullet points, no headings. Reply with ONLY " +
  "the sentences, nothing else.\n\n";

function looksLikeLegalText(text) {
  const t = String(text || "");
  return (
    /\bsection\s+\d+[a-z]?\b/i.test(t) ||
    /\barticle\s+\d+[a-z]?\b/i.test(t) ||
    /\bact\s+of\s+\d{4}\b/i.test(t) ||
    /\b(under|pursuant to|in accordance with)\s+(section|article)\b/i.test(t) ||
    /\bparagraph\s+\d+[a-z]?\b/i.test(t)
  );
}

async function agentPlainDetail(bill, summary) {
  try {
    const reply = await callGemini(
      CONFIG.geminiSummaryModel,
      PLAIN_DETAIL_PROMPT +
        `Bill title: ${bill.title}\n` +
        `Plain-English summary: ${summary || ""}\n` +
        `Legal long title: ${(bill.detail || bill.text || "").slice(0, 3000)}`
    );
    const text = String(reply || "").replace(/\s+/g, " ").trim();
    // Reject placeholders, refusals, and replies that slipped back into
    // legal language — an empty plainDetail is fine, the site falls back.
    if (!text || looksLikePlaceholder(text) || looksLikeLegalText(text)) {
      console.log("  (plain-English detail came back unusable — leaving it blank)");
      return "";
    }
    // Keep it short: 3-4 sentences, at most ~600 characters.
    // Split after . ! ? only when a new sentence starts, so "1.5 million" or
    // "No. 3" is not chopped in half.
    const sentences = text.split(/(?<=[.!?])\s+(?=[A-Z\u00C0-\u00DE"'])/);
    const kept = sentences.slice(0, 4).map((s) => s.trim()).join(" ").trim();
    return kept.length > 600 ? truncateAtWord(kept, 600) : kept;
  } catch (e) {
    console.log(`  (plain-English detail failed: ${e.message} — leaving it blank)`);
    return "";
  }
}

// ---------- Topic tags (AI-labelled) ----------
// Every ballot gets 1-2 topic tags from this FIXED list only — the list
// is the whole vocabulary, so the AI can never invent a tag. The tags
// are AI-suggested, not the parliament's own categories: neither feed
// labels bills by topic, and the site says so next to the filters.
// Fail-open, always: a ballot with no usable tags is saved without
// topicTags (the backfill picks it up on a later run), and a re-run
// never overwrites tags a ballot already has.
const TOPIC_TAGS = [
  "Health", "Housing", "Money & Tax", "Justice & Crime", "Environment",
  "Education", "Transport", "Work & Welfare", "Immigration", "Defence",
  "Media & Culture", "Other",
];

// Keep only tags from the fixed list, at most 2, in list order (so the
// order is stable no matter what order the model returns them in).
// Returns [] when nothing usable came back — no tag is better than a
// wrong tag.
function validateTopicTags(topics) {
  if (!Array.isArray(topics)) return [];
  const kept = [];
  for (const t of topics) {
    const name = String(t || "").trim();
    if (TOPIC_TAGS.includes(name) && !kept.includes(name)) kept.push(name);
    if (kept.length >= 2) break;
  }
  return TOPIC_TAGS.filter((t) => kept.includes(t));
}

// One cheap Gemini call (the Agent 1 model) to tag one ballot from its
// title + summary + legal long title. Used by the backfill for ballots
// saved before tags existed. Returns [] on any failure or unusable
// reply — the ballot is left untagged and retried on a later run.
async function agentTopicTags(bill, summary) {
  try {
    const reply = await callGemini(
      CONFIG.geminiSummaryModel,
      "Pick the 1 or 2 topics that best describe what this proposed law " +
        "is about, from this list ONLY — do not invent any other topic:\n" +
        TOPIC_TAGS.join(", ") + ".\n" +
        'Reply with ONLY a JSON object like {"topics": ["Health"]}.\n' +
        "- Pick 2 only when the bill is clearly about two of the topics.\n" +
        '- Use "Other" only when none of the other topics fits.\n\n' +
        `Bill title: ${bill.title}\n` +
        `Plain-English summary: ${summary || ""}\n` +
        `Legal long title: ${(bill.detail || bill.text || "").slice(0, 2000)}`
    );
    const parsed = parseJsonLoose(reply);
    return validateTopicTags(parsed && parsed.topics);
  } catch (e) {
    console.log(`  (topic tags failed: ${e.message} — leaving this ballot untagged)`);
    return [];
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

// ---------- Stage outcomes (Ireland only) ----------
// Tapping a timeline dot shows what happened at that stage: the vote
// count when the stage was decided by a recorded division, "Passed — no
// recorded vote" when it passed on a voice vote, "In progress" for the
// stage the bill is at now. The data is saved per ballot as stageOutcomes:
// [{ stage, house, prog, date, outcome, forVotes, againstVotes }]
//   outcome: "carried" | "lost" | "passed" | "in-progress"
//   forVotes/againstVotes: Tá/Níl tallies, or null when there was no
//   recorded vote. prog is the Oireachtas progressStage (1-5 first House,
//   6-9 second House) — the site needs it to match a stage to its dot.
//   date is the date of the vote when a division decided the stage, else
//   the stage's first date (a stage debated over several sittings is
//   decided on the last one).
//
// Where it comes from: the Oireachtas votes endpoint
// (GET /v1/votes?date_start=D&date_end=D&chamber=dail|seanad — note
// date_start/date_end, not "date") returns that day's divisions. A
// division belongs to a stage only when ALL of these hold:
//   * its subject starts with "Question put" — a vote on the stage itself.
//     "Amendment put" is a vote on an amendment, not the stage.
//   * its debate section matches the bill's debate entry for that stage
//     (same debate record URI and debateSectionId). This is the link that
//     stops one division being claimed by two stages: on 2026-10-21 the
//     Defence Bill had two divisions with identical tallies (79–71), one
//     in the "Second Stage (Resumed)" section and one in the "Referral to
//     Select Committee" section — title matching alone would claim both.
//   * exactly one division matches, and no other stage claims the same
//     division. Zero matches means the stage passed on a voice vote;
//     more than one, or a division claimed by two stages, means match
//     none — the stage is shown as passed with no tallies, never with
//     another stage's vote.
// The stageOutcome field on the bill record itself is almost always null,
// so it is not used. Committee debates held in a select committee (not
// the Dáil/Seanad chamber) have no plenary division to match — those
// stages stay "passed" with no tallies. Division queries are cached per
// date+chamber within a run, so a day's divisions are fetched once
// however many bills debated that day.

// Does a debate title name this stage? "Referral to Select Committee"
// is excluded: it is the motion referring the bill on, not the stage
// debate itself.
function stageNameMatches(title, prog) {
  const t = String(title || "").toLowerCase();
  if (/referral/.test(t)) return false;
  if (prog === 1) return /first stage/.test(t);
  if (prog === 2 || prog === 6) return /second stage/.test(t);
  if (prog === 3 || prog === 7) return /committee stage/.test(t);
  if (prog === 4 || prog === 8) return /report/.test(t);
  if (prog === 5 || prog === 9) return /fifth stage|final stage/.test(t);
  return false;
}

// The bill's debate entry for one stage: prefer a debate on one of the
// stage's own dates whose title names the stage; otherwise any debate
// naming the stage (earliest first — e.g. a Committee Stage debated
// weeks after the stage was ordered). Returns null if there is none.
function pickStageDebate(debates, stageDates) {
  if (!debates.length) return null;
  const onDate = debates.filter((d) => d && stageDates.includes(d.date));
  const pool = onDate.length ? onDate : debates;
  return pool.slice().sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))[0];
}

// The recorded division that decided one stage, or null.
// `debates` are the bill's debate entries naming the stage AND held in
// the stage's own House (a stage debated over two sittings has two —
// e.g. Second Stage on 2026-05-28 and again, resumed, on 2026-06-10).
// The deciding vote is the latest one: the question is put at the end
// of the stage's consideration. So: for each entry, the divisions in its
// own debate section whose subject is "Question put" (at most one per
// entry is expected); prefer entries on the stage's own dates, otherwise
// the latest date; if two entries on the same latest date each have one,
// the vote is ambiguous — match none. `divCache` is a per-run Map keyed
// by "date|chamber" so a day's divisions are fetched once. Returns
// { uri, outcome, forVotes, againstVotes }.
async function findStageDivision(debates, stageDates, divCache, stats) {
  const perEntry = []; // [{ debate, div }]
  for (const debate of debates) {
    const chamber = ieHouseName((debate.chamber || {}).showAs);
    if (chamber !== "Dáil" && chamber !== "Seanad") continue; // committee debate: no plenary division
    const chamberCode = chamber === "Seanad" ? "seanad" : "dail";
    const date = debate.date;
    if (!date) continue;
    const key = date + "|" + chamberCode;
    let divs = divCache.get(key);
    if (!divs) {
      const data = await fetchJson(
        `https://api.oireachtas.ie/v1/votes?date_start=${date}&date_end=${date}&chamber=${chamberCode}&limit=1000`
      );
      divs = ((data && data.results) || []).map((r) => r && r.division).filter(Boolean);
      divCache.set(key, divs);
      stats.divisionQueries++;
      stats.divisionsFetched += divs.length;
    }
    const mine = divs.filter((dv) => {
      const subj = (dv.subject && dv.subject.showAs) || "";
      if (!/^Question put/i.test(subj)) return false; // amendment/motion votes are not the stage
      const db = dv.debate || {};
      if (db.debateSection !== debate.debateSectionId) return false;
      if (db.uri && debate.uri && db.uri !== debate.uri) return false;
      return true;
    });
    if (mine.length === 1) {
      perEntry.push({ debate, div: mine[0] });
    } else if (mine.length > 1) {
      // Two "Question put" votes in one debate section: cannot tell
      // which decided the stage.
      stats.ambiguousDropped = (stats.ambiguousDropped || 0) + 1;
    }
  }
  if (!perEntry.length) return null;
  // Prefer an entry on one of the stage's own dates; otherwise the latest.
  const onDate = perEntry.filter((p) => stageDates.includes(p.debate.date));
  const pool = (onDate.length ? onDate : perEntry).slice()
    .sort((a, b) => (a.debate.date < b.debate.date ? -1 : a.debate.date > b.debate.date ? 1 : 0));
  const latestDate = pool[pool.length - 1].debate.date;
  const latest = pool.filter((p) => p.debate.date === latestDate);
  if (latest.length !== 1) return null; // two sittings on the same day each with a vote
  const dv = latest[0].div;
  const outcome = dv.outcome === "Lost" ? "lost" : dv.outcome === "Carried" ? "carried" : null;
  if (!outcome) return null;
  const ta = dv.tallies && dv.tallies.taVotes;
  const nil = dv.tallies && dv.tallies.nilVotes;
  // The member lists behind the tallies, for the constituency heatmap:
  // [{ code, showAs }] per side. buildStageOutcomesIe maps each code to
  // a constituency (Dáil divisions only). The lists are returned raw
  // here so the caller can decide whether they are usable — a stage
  // whose lists do not match its tallies gets no memberVotes, never a
  // half-invented map.
  const membersOf = (tally) => ((tally && tally.members) || [])
    .map((m) => (m && m.member) || {})
    .filter((m) => m.memberCode)
    .map((m) => ({ code: m.memberCode, showAs: m.showAs || "" }));
  return {
    uri: dv.uri || "",
    outcome,
    forVotes: (ta && typeof ta.tally === "number") ? ta.tally : null,
    againstVotes: (nil && typeof nil.tally === "number") ? nil.tally : null,
    // The date of the vote itself. A stage can span several sittings
    // (e.g. Committee Stage debated on three dates), so this is not
    // always the stage's first date.
    // No debate URL is saved: the debate URIs in the feed are AKN URIs
    // that return 403 in a normal browser, and no human-readable debate
    // URL can be built from the feed data.
    date: latest[0].debate.date || "",
    taMembers: membersOf(ta),
    nilMembers: membersOf(nil),
  };
}

// ---------- Member votes for the constituency heatmap (Ireland) ----------
// The division record lists who voted which way (memberCode per side),
// but not their constituency. That comes from the members endpoint:
// GET /v1/members?house=dail&limit=1000&skip=N lists every member ever
// (1,929 — the endpoint has no "current only" filter), so the whole set
// is fetched in two calls and only the 34th Dáil membership is kept.
// memberCode -> { name, constituency }. A member who left mid-term
// (their 34th Dáil membership has an end date) is still mapped — they
// held the seat when they voted. The map is fetched once per run and
// cached in `cache` (a plain object the caller owns); a fetch failure
// stores null, so the run carries on with tallies only (fail-open).
async function fetchDailMemberMap(cache) {
  if (cache && "dail" in cache) return cache.dail;
  let map = null;
  try {
    const all = [];
    for (let skip = 0; skip < 2000; skip += 1000) {
      const data = await fetchJson(
        `https://api.oireachtas.ie/v1/members?house=dail&limit=1000&skip=${skip}`
      );
      const batch = ((data && data.results) || []).map((r) => r && r.member).filter(Boolean);
      all.push(...batch);
      if (batch.length < 1000) break;
    }
    map = {};
    for (const m of all) {
      for (const ent of m.memberships || []) {
        const ms = (ent && ent.membership) || ent || {};
        const h = ms.house || {};
        if (String(h.houseNo) !== "34" || h.houseCode !== "dail") continue;
        const reps = ms.represents || [];
        const rep = (reps[0] && reps[0].represent) || reps[0] || {};
        map[m.memberCode] = {
          name: m.fullName || "",
          constituency: rep.showAs || "",
        };
      }
    }
    console.log(`  Dáil member map: ${Object.keys(map).length} members with a 34th Dáil constituency.`);
  } catch (e) {
    console.log(`  (could not fetch Dáil members: ${e.message} — stages keep tallies only, no heatmap data)`);
    map = null;
  }
  if (cache) cache.dail = map;
  return map;
}

// Turn one matched division's member lists into the memberVotes saved
// on the stage entry: [{ name, vote, constituency }], sorted by
// constituency then name so the stored order is stable run to run.
// vote is "for" (Tá) or "against" (Níl). Returns null — no memberVotes
// at all — unless EVERYTHING checks out:
//   * the member lists explain the tallies exactly (list length ==
//     tally on each side; verified live: Broadcasting 102/102 and
//     44/44, Defence 79/79 and 71/71),
//   * every voting member maps to a constituency in the 34th Dáil.
// A partial map would colour some constituencies from incomplete data,
// so a single unmapped member drops the whole stage's map — the stage
// still shows its tallies, just no heatmap.
function buildMemberVotesIe(taMembers, nilMembers, memberMap, forVotes, againstVotes) {
  if (!memberMap) return null;
  if (!Array.isArray(taMembers) || !Array.isArray(nilMembers)) return null;
  if (typeof forVotes !== "number" || typeof againstVotes !== "number") return null;
  if (taMembers.length !== forVotes || nilMembers.length !== againstVotes) return null;
  const out = [];
  const add = (list, vote) => {
    for (const m of list) {
      const hit = memberMap[m.code];
      if (!hit || !hit.constituency) return false;
      // fullName from the members endpoint ("Ciarán Ahern"); fall back
      // to the division list's "Surname, Firstname." form.
      let name = hit.name;
      if (!name && m.showAs) {
        const parts = String(m.showAs).replace(/\.$/, "").split(",");
        name = parts.length === 2
          ? (parts[1].trim() + " " + parts[0].trim())
          : String(m.showAs).replace(/\.$/, "");
      }
      out.push({ name: name || m.code, vote, constituency: hit.constituency });
    }
    return true;
  };
  if (!add(taMembers, "for")) return null;
  if (!add(nilMembers, "against")) return null;
  out.sort((a, b) =>
    (a.constituency < b.constituency ? -1 : a.constituency > b.constituency ? 1 : 0) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

// Build the stageOutcomes array for one Irish bill record (the full
// object from the legislation detail endpoint, with stages[] and
// debates[]). One entry per stage reached, in stage order. The current
// stage is "in-progress"; completed stages are "passed" unless a
// confidently matched division says "carried"/"lost". Never throws:
// on any unexpected shape it returns what it has so far.
async function buildStageOutcomesIe(bill, divCache, stats, memberCache = {}) {
  const cs = ieCurrentStage(bill);
  const isAct = bill.status === "Enacted" || !!bill.act;
  const stageList = ((bill.stages || []).map((s) => (s && s.event) || {}).filter((e) => e.showAs))
    .map((e) => ({
      showAs: e.showAs,
      prog: Number(e.progressStage) || 0,
      dates: ((e.dates || []).map((d) => d.date).filter(Boolean)),
      chamber: ((e.chamber || {}).showAs || ""),
    }))
    .filter((s) => s.prog >= 1 && s.prog <= 9)
    .sort((a, b) => a.prog - b.prog);
  // The feed sometimes repeats a stage entry; keep the first of each prog.
  const seenProg = new Set();
  const stages = stageList.filter((s) => {
    if (seenProg.has(s.prog)) return false;
    seenProg.add(s.prog);
    return true;
  });

  const built = [];
  for (const st of stages) {
    const isCurrent = !isAct && st.prog === cs.prog;
    // The stage's House: the stage's own chamber, falling back to prog
    // (1-5 = the House it started in, 6-9 = the other House) when the
    // chamber names a committee instead. Division matching must stay
    // inside this House — the other House's debate of the same stage
    // (e.g. Seanad Second Stage) is a different vote.
    const stageHouse = ieStageHouse({ chamber: st.chamber, prog: st.prog }, (bill.originHouse || {}).showAs);
    const debatesNamed = (bill.debates || []).filter((d) => d && stageNameMatches(d.showAs, st.prog));
    const debatesInHouse = stageHouse
      ? debatesNamed.filter((d) => ieHouseName((d.chamber || {}).showAs) === stageHouse)
      : debatesNamed;
    // The debate link may be a committee debate (no plenary division to
    // match, but still the record of the stage), so fall back to any
    // debate naming the stage when none is in the stage's own House.
    const debate = pickStageDebate(debatesInHouse.length ? debatesInHouse : debatesNamed, st.dates);
    const entry = {
      stage: st.showAs,
      house: stageHouse || "",
      prog: st.prog,
      date: st.dates[0] || (debate && debate.date) || "",
      outcome: isCurrent ? "in-progress" : "passed",
      forVotes: null,
      againstVotes: null,
    };
    let divUri = "";
    if (!isCurrent && debatesInHouse.length) {
      try {
        const div = await findStageDivision(debatesInHouse, st.dates, divCache, stats);
        if (div) {
          entry.outcome = div.outcome;
          entry.forVotes = div.forVotes;
          entry.againstVotes = div.againstVotes;
          divUri = div.uri;
          // Show the date of the vote, not the stage's first date: a
          // stage debated over several sittings is decided on the
          // last one.
          if (div.date) entry.date = div.date;
          // Member votes for the constituency heatmap — Dáil divisions
          // only. Senators have no constituency, so a Seanad stage
          // never gets a map; a stage whose member lists do not check
          // out gets tallies only (see buildMemberVotesIe).
          if (stageHouse === "Dáil") {
            const memberMap = await fetchDailMemberMap(memberCache);
            const mv = buildMemberVotesIe(
              div.taMembers, div.nilMembers, memberMap, div.forVotes, div.againstVotes
            );
            if (mv) {
              entry.memberVotes = mv;
              stats.memberVotes = (stats.memberVotes || 0) + 1;
            } else {
              console.log(`  (no member votes for ${entry.stage}: member lists did not check out — tallies kept, no map)`);
            }
          }
        }
      } catch (e) {
        console.log(`  (could not check divisions for ${entry.stage}: ${e.message.slice(0, 80)} — shown as passed)`);
      }
    }
    built.push({ entry, divUri });
  }
  // One division cannot decide two stages: if two stages claimed the same
  // division (e.g. "Report and Final Stages" debated together), neither
  // gets its tallies.
  const claims = {};
  for (const b of built) if (b.divUri) claims[b.divUri] = (claims[b.divUri] || 0) + 1;
  for (const b of built) {
    if (b.divUri && claims[b.divUri] > 1) {
      b.entry.outcome = "passed";
      b.entry.forVotes = null;
      b.entry.againstVotes = null;
      // The member votes go too: the same division's voters cannot be
      // shown as deciding two stages, any more than its tallies can.
      // (Without this, "Report and Final Stages" debated together left
      // the same 136 voters attached to both stages.)
      delete b.entry.memberVotes;
      if (stats.memberVotes) stats.memberVotes--;
      stats.ambiguousDropped = (stats.ambiguousDropped || 0) + 1;
    } else if (b.divUri) {
      stats.matched = (stats.matched || 0) + 1;
    }
  }
  return built.map((b) => b.entry);
}

// ---------- Stage outcomes (UK) ----------
// Same idea as the Irish ones (see above), but the data is thinner, so
// tallies are rarer — and that is honest, not a bug:
//   * The UK Bills API has no outcome field on stages at all.
//   * The Commons votes API (commonsvotes-api.parliament.uk,
//     GET /data/divisions.json/search?startDate=D&endDate=D — free, no
//     key) lists that day's divisions with title, AyeCount and NoCount,
//     but no bill link. The `query` parameter does NOT reliably filter
//     (a query that matches nothing returns the day's latest divisions
//     anyway), so matching is done client-side: the division's title must
//     be exactly "<short title>: Second Reading" or "<short title>:
//     Third Reading", on the stage's own sitting date (or the next day,
//     for a deferred division). "Reasoned Amendment to Second Reading"
//     is a vote on the amendment, not the stage, and the exact-title
//     match excludes it.
//   * Only 2nd and 3rd readings in the Commons are matched. Report stage
//     is decided by amendment votes ("... Report Stage: Amendment 1"),
//     never by one division; Committee stage the same ("... Committee:
//     Clause 98 stand part"); consideration of amendments is a series of
//     motions ("Motion to disagree with Lords Amendment N"), not one
//     vote — so those stages stay "passed" with no tallies.
//   * Lords stages are not matched at all: Lords divisions live in a
//     separate feed, and those stages stay "passed" with no tallies.
//   * A day returns at most 25 divisions from this endpoint. If a day
//     comes back with exactly 25, the page may be truncated, so the
//     match is abandoned for that day (fail-open) rather than risking a
//     wrong tally.
// Entries use the same prog convention as the Irish ones so the site can
// share its dot mapping: 1-5 first House (1st, 2nd, Committee, Report,
// 3rd), 6-9 second House (2nd, Committee, Report, 3rd — the second
// House skips 1st reading, so no prog is saved for it), 10 for
// consideration of amendments, 11 for Royal Assent. Non-route stages
// ("Programme motion", "Money resolution", "Carry-over motion",
// "Bill reintroduced"...) get no entry. Never throws: on any unexpected
// shape it returns what it has so far.

// Map one UK stage (from /Bills/{id}/Stages) to its prog, or 0 when it
// is not a route stage. `originatingHouse` is the House the bill
// started in ("Commons"/"Lords").
function ukStageProg(description, house, originatingHouse) {
  const s = String(description || "").toLowerCase();
  const h = String(house || "").toLowerCase();
  const o = String(originatingHouse || "").toLowerCase();
  if (!h || !o) return 0;
  const second = h !== o;
  if (/royal assent/.test(s)) return 11;
  if (/consideration/.test(s)) return second ? 0 : 10;
  if (/1st reading/.test(s)) return second ? 0 : 1;
  if (/2nd reading/.test(s)) return second ? 6 : 2;
  if (/committee/.test(s)) return second ? 7 : 3;
  if (/report/.test(s)) return second ? 8 : 4;
  if (/3rd reading/.test(s)) return second ? 9 : 5;
  return 0;
}

// The recorded Commons division that decided one reading stage, or null.
// `dates` are the stage's sitting dates (YYYY-MM-DD). The deciding vote
// is on the last sitting day (a reading is normally one day), so dates
// are checked latest first; each date is also checked the next day, for
// a deferred division. `divCache` is a per-run Map keyed by
// "uk|YYYY-MM-DD" so a day's divisions are fetched once. Returns
// { outcome, forVotes, againstVotes, date }.
async function findUkStageDivision(shortTitle, keyword, dates, divCache, stats) {
  const norm = String(shortTitle || "")
    .replace(/\s*\[HL\]\s*/gi, "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!norm) return null;
  const want = `${norm}: ${keyword.toLowerCase()}`;
  const dayAfter = (d) => {
    const dt = new Date(d + "T00:00:00Z");
    dt.setUTCDate(dt.getUTCDate() + 1);
    return dt.toISOString().slice(0, 10);
  };
  const ordered = [...new Set(dates)].sort().reverse();
  for (const sitting of ordered) {
    for (const date of [sitting, dayAfter(sitting)]) {
      const key = "uk|" + date;
      let divs = divCache.get(key);
      if (!divs) {
        const data = await fetchJson(
          `https://commonsvotes-api.parliament.uk/data/divisions.json/search?startDate=${date}&endDate=${date}`
        );
        divs = Array.isArray(data) ? data : [];
        divCache.set(key, divs);
        stats.divisionQueries++;
        stats.divisionsFetched += divs.length;
        if (divs.length >= 25) {
          // Page cap hit: the day may have more divisions than were
          // returned, so a match here could be the wrong one — abandon
          // this day rather than risk a wrong tally.
          console.log(`  (Commons divisions for ${date} hit the 25-result page cap — no match attempted that day)`);
          stats.ambiguousDropped = (stats.ambiguousDropped || 0) + 1;
          continue;
        }
      }
      const mine = divs.filter((dv) =>
        String((dv && dv.Title) || "").replace(/\s+/g, " ").trim().toLowerCase() === want
      );
      if (mine.length === 1) {
        const dv = mine[0];
        const aye = dv.AyeCount, no = dv.NoCount;
        if (typeof aye !== "number" || typeof no !== "number") return null;
        return {
          outcome: aye > no ? "carried" : "lost",
          forVotes: aye,
          againstVotes: no,
          date: String(dv.Date || "").slice(0, 10) || date,
          // The division's id, so the caller can fetch the member-level
          // record (/data/division/{id}.json) for the heatmap. The
          // search results do NOT carry the member lists — only the
          // detail record does.
          divisionId: dv.DivisionId,
        };
      }
      if (mine.length > 1) {
        stats.ambiguousDropped = (stats.ambiguousDropped || 0) + 1;
        return null;
      }
    }
  }
  return null;
}

// ---------- Member votes for the constituency heatmap (UK) ----------
// The Commons votes search results carry only the tallies. The
// member-level record is GET /data/division/{DivisionId}.json: full
// Ayes/Noes lists, each member with Name and MemberFrom (their
// constituency). Two quirks, both verified live:
//   * Tellers are listed separately (AyeTellers/NoTellers) and are NOT
//     in the Ayes/Noes lists, and the official AyeCount/NoCount match
//     the lists, not lists+tellers (verified: division 2044, Ayes 180
//     listed of 180 counted, 2 tellers separate; the official result
//     is "Ayes, 180, Noes, 307"). So memberVotes uses the lists only,
//     and a teller's constituency shows "No vote recorded" on the map
//     — the record itself does not count their vote in the tally.
//   * The lists can be a few names short of the count on a side
//     (verified: division 2277, Ayes 303 listed of 304 counted;
//     division 2493, Noes 161 of 164; division 2416, Ayes 407 of
//     411) — and, rarely, one name LONG (verified: division 2406,
//     Ayes 265 listed of 264 counted; division 2517, 251 of 250 —
//     no duplicates, no overlap, tellers not in the lists: one
//     member's vote is listed but not in the official count, most
//     likely a vote later disallowed). A handful of names' difference
//     either way is a source-data quirk, not a wrong match — the
//     listed members are all real votes — so the check below tolerates
//     a difference of up to 5 names or 2% of the count per side, and
//     drops the map only when the gap is bigger. The few unlisted (or
//     extra-listed) members' constituencies show "No vote recorded"
//     on the map where the record does not name them, so no vote is
//     invented for them.
// Constituency names are checked against the ONS July 2024
// Westminster names as the site knows them (normalised: accents off,
// case and punctuation ignored — the API writes "Montgomeryshire and
// Glyndŵr" where ONS writes "Montgomeryshire and Glyndwr"). The list
// is passed in by the caller as a Set of normalised names; when it is
// not supplied, every name is accepted as-is (the site still
// normalises when it joins them to the map). Returns null unless
// everything checks out — a stage with no usable member data keeps
// its tallies and gets no map.
function normalizeConstituencyName(s) {
  return String(s || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

async function fetchUkDivisionMembers(divisionId, divCache, stats) {
  const key = "ukdiv|" + divisionId;
  let detail = divCache.get(key);
  if (!detail) {
    detail = await fetchJson(
      `https://commonsvotes-api.parliament.uk/data/division/${divisionId}.json`
    );
    divCache.set(key, detail);
    stats.divisionDetailQueries = (stats.divisionDetailQueries || 0) + 1;
  }
  return detail;
}

function buildMemberVotesUk(detail, knownConstituencies) {
  if (!detail || !Array.isArray(detail.Ayes) || !Array.isArray(detail.Noes)) return null;
  const ayeCount = detail.AyeCount, noCount = detail.NoCount;
  if (typeof ayeCount !== "number" || typeof noCount !== "number") return null;
  // Lists close to the counts on each side (see the header note): a
  // list may be a few names short or long, but never far off.
  const closeEnough = (listed, counted) =>
    Math.abs(listed - counted) <= Math.max(5, Math.round(counted * 0.02));
  if (!closeEnough(detail.Ayes.length, ayeCount)) return null;
  if (!closeEnough(detail.Noes.length, noCount)) return null;
  const out = [];
  const add = (list, vote) => {
    for (const m of list) {
      const constituency = (m && m.MemberFrom) || "";
      const name = (m && m.Name) || "";
      if (!constituency || !name) return false;
      if (knownConstituencies && !knownConstituencies.has(normalizeConstituencyName(constituency))) return false;
      out.push({ name, vote, constituency });
    }
    return true;
  };
  if (!add(detail.Ayes, "for")) return null;
  if (!add(detail.Noes, "against")) return null;
  out.sort((a, b) =>
    (a.constituency < b.constituency ? -1 : a.constituency > b.constituency ? 1 : 0) ||
    (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

// Build the stageOutcomes array for one UK bill: `detail` is the
// /Bills/{id} record, `stages` the /Bills/{id}/Stages items. One entry
// per route stage reached, in route order. The current stage is
// "in-progress"; completed stages are "passed" unless a confidently
// matched Commons division says "carried"/"lost".
async function buildStageOutcomesUk(detail, stages, divCache, stats) {
  const origin = (detail && detail.originatingHouse) || "";
  const cur = (detail && detail.currentStage) || {};
  const curDesc = String(cur.description || "").toLowerCase();
  const curHouse = String(cur.house || "").toLowerCase();
  const shortTitle = (detail && detail.shortTitle) || (detail && detail.longTitle) || "";
  const isAct = !!(detail && detail.isAct);
  const seenProg = new Set();
  const list = [];
  for (const st of stages || []) {
    const prog = ukStageProg(st.description, st.house, origin);
    if (!prog || seenProg.has(prog)) continue;
    seenProg.add(prog);
    list.push({
      prog,
      description: st.description || "",
      house: st.house || "",
      dates: ((st.stageSittings || []).map((s) => String(s.date || "").slice(0, 10)).filter(Boolean)),
    });
  }
  list.sort((a, b) => a.prog - b.prog);
  // The Stages endpoint lists the whole route, including stages that
  // have not happened yet (no sitting dates, or a first sitting in the
  // future). Those get no entry — a stage that has not sat yet is
  // neither "passed" nor decided. The current stage is the exception:
  // it is in progress even before its first sitting.
  const today = new Date().toISOString().slice(0, 10);
  const reached = list.filter((st) => {
    const cur = !isAct &&
      st.description.toLowerCase() === curDesc &&
      st.house.toLowerCase() === curHouse;
    return cur || (st.dates.length && st.dates[0] <= today);
  });
  const built = [];
  for (const st of reached) {
    const isCurrent = !isAct &&
      st.description.toLowerCase() === curDesc &&
      st.house.toLowerCase() === curHouse;
    const entry = {
      stage: st.description,
      house: st.house || "",
      prog: st.prog,
      date: st.dates[0] || "",
      outcome: isCurrent ? "in-progress" : "passed",
      forVotes: null,
      againstVotes: null,
    };
    // Only Commons 2nd/3rd readings are decided by a single division
    // (see the header note above). Everything else stays "passed".
    const keyword =
      (st.prog === 2 || st.prog === 6) ? "Second Reading" :
      (st.prog === 5 || st.prog === 9) ? "Third Reading" : "";
    if (!isCurrent && keyword && st.house.toLowerCase() === "commons" && st.dates.length) {
      try {
        const div = await findUkStageDivision(shortTitle, keyword, st.dates, divCache, stats);
        if (div) {
          entry.outcome = div.outcome;
          entry.forVotes = div.forVotes;
          entry.againstVotes = div.againstVotes;
          if (div.date) entry.date = div.date;
          stats.matched = (stats.matched || 0) + 1;
          // Member votes for the constituency heatmap: one extra call
          // to the division detail record. A stage whose member lists
          // do not check out keeps its tallies and gets no map (see
          // buildMemberVotesUk). Lords stages never reach here.
          if (div.divisionId) {
            try {
              const detail = await fetchUkDivisionMembers(div.divisionId, divCache, stats);
              const mv = buildMemberVotesUk(detail);
              if (mv) {
                entry.memberVotes = mv;
                stats.memberVotes = (stats.memberVotes || 0) + 1;
              } else {
                console.log(`  (no member votes for ${entry.stage}: member lists did not check out — tallies kept, no map)`);
              }
            } catch (e) {
              console.log(`  (could not fetch Commons division ${div.divisionId} for ${entry.stage}: ${e.message.slice(0, 80)} — tallies kept, no map)`);
            }
          }
        }
      } catch (e) {
        console.log(`  (could not check Commons divisions for ${entry.stage}: ${e.message.slice(0, 80)} — shown as passed)`);
      }
    }
    built.push(entry);
  }
  return built;
}

// ---------- Stage refresh for ballots already on the site ----------
// A ballot is created once, but the bill keeps moving. Each run, re-fetch the
// current stage for UK ballots already in /issues and update ONLY the stage
// fields. No AI is called; titles, summaries and votes are never touched.
// Acts (isAct already true) are finished, so they are not re-checked.
// For Irish and UK ballots the refresh also rebuilds stageOutcomes (what
// happened at each stage — see "Stage outcomes" above), so tapping a
// timeline dot stays correct as bills move.
async function refreshStages(db, existing) {
  const base = "https://bills-api.parliament.uk/api/v1";
  // Division lookups are cached per date+chamber within this run, so a
  // day's divisions are fetched once however many bills debated that day.
  const divCache = new Map();
  const divStats = { divisionQueries: 0, divisionsFetched: 0, matched: 0, ambiguousDropped: 0 };
  // The Dáil member->constituency map is fetched once per run, the
  // first time a Dáil division needs it (see fetchDailMemberMap).
  const memberCache = {};
  const rows = Object.entries(existing).filter(
    ([, i]) => i && (/^uk-\d+$/.test(String(i.sourceId || "")) || /^ie-\d+-\d+$/.test(String(i.sourceId || ""))) && !i.isAct
  );
  if (!rows.length || CONFIG.maxStageRefresh === 0) return { checked: 0, updated: 0, failed: 0, staleNew: 0, ...divStats };

  // If there are more ballots than the per-run cap, rotate through them by day
  // so every ballot gets checked over a few days instead of the same first N.
  const day = Math.floor(Date.now() / 86400000);
  const start = rows.length > CONFIG.maxStageRefresh ? (day * CONFIG.maxStageRefresh) % rows.length : 0;
  const batch = [];
  for (let k = 0; k < Math.min(rows.length, CONFIG.maxStageRefresh); k++) {
    batch.push(rows[(start + k) % rows.length]);
  }

  let checked = 0, updated = 0, failed = 0, staleNew = 0;
  console.log(`\nRefreshing stage for ${batch.length} existing ballot(s)...`);
  for (const [key, issue] of batch) {
    const sourceId = String(issue.sourceId);
    try {
      const fresh = {};
      if (sourceId.startsWith("ie-")) {
        // Irish ballot: ie-<year>-<no>. One detail call per bill.
        const [, year, no] = sourceId.split("-");
        const detail = await fetchJson(
          `https://api.oireachtas.ie/v1/legislation?bill_year=${year}&bill_no=${no}&limit=5`
        );
        // Never trust results[0]: if the API ignored the year/number filter it
        // would be some other bill, and we would write ITS stage onto this ballot.
        const hit = ((detail && detail.results) || []).find(
          (r) => r && r.bill && String(r.bill.billYear) === year && String(r.bill.billNo) === no
        );
        const bill = hit && hit.bill;
        checked++;
        if (!bill) {
          failed++;
          console.log(`  (no exact match for ${sourceId} — left unchanged)`);
          continue;
        }
        const cs = ieCurrentStage(bill);
        fresh.stage = cs.showAs || "";
        fresh.stageHouse = ieStageHouse(cs, (bill.originHouse || {}).showAs);
        fresh.originatingHouse = ieHouseName((bill.originHouse || {}).showAs);
        fresh.isAct = bill.status === "Enacted" || !!bill.act;
        // "No movement" stale flag, recomputed from the live feed.
        const movement = staleFor(ieLastMovement(bill), new Date());
        fresh.lastMovement = movement.lastMovement;
        fresh.stale = movement.stale;
        // Stage outcomes for the tap-a-dot view: what happened at each
        // stage the bill has reached (vote counts where a division
        // decided it). Rebuilt every refresh so it stays correct.
        try {
          const outcomes = await buildStageOutcomesIe(bill, divCache, divStats, memberCache);
          if (outcomes && outcomes.length) fresh.stageOutcomes = outcomes;
        } catch (e) {
          console.log(`  (could not build stage outcomes for ${sourceId}: ${e.message.slice(0, 80)} — left unchanged)`);
        }
        // Backfill the detail-view fields if this ballot does not have them yet.
        fresh.detail = htmlToText(bill.longTitleEn);
        fresh.sponsor = ieSponsorName(bill);
      } else {
        const billId = sourceId.slice(3);
        const detail = await fetchJson(`${base}/Bills/${billId}`);
        checked++;
        if (!detail) continue;
        if (detail.currentStage) {
          fresh.stage = detail.currentStage.description || "";
          fresh.stageHouse = detail.currentStage.house || "";
        }
        if (typeof detail.originatingHouse === "string" && detail.originatingHouse) {
          fresh.originatingHouse = detail.originatingHouse;
        }
        if (typeof detail.isAct === "boolean") fresh.isAct = detail.isAct;
        // "No movement" stale flag, recomputed from the live feed.
        if (detail.lastUpdate) {
          const movement = ukLastMovement(detail);
          fresh.lastMovement = movement.lastMovement;
          fresh.stale = movement.stale;
        }
        // Stage outcomes for the tap-a-dot view: what happened at each
        // stage the bill has reached (Commons 2nd/3rd reading tallies
        // where a division decided the stage — see "Stage outcomes (UK)"
        // above). Rebuilt every refresh so it stays correct.
        try {
          const stagesData = await fetchJson(`${base}/Bills/${billId}/Stages`);
          const outcomes = await buildStageOutcomesUk(detail, (stagesData && stagesData.items) || [], divCache, divStats);
          if (outcomes && outcomes.length) fresh.stageOutcomes = outcomes;
        } catch (e) {
          console.log(`  (could not build stage outcomes for ${sourceId}: ${e.message.slice(0, 80)} — left unchanged)`);
        }
        // Backfill the detail-view fields if this ballot does not have them yet.
        // The detail record carries the sponsor the list endpoint lacks.
        if (detail.longTitle) fresh.detail = detail.longTitle;
        fresh.sponsor = ukSponsorName(detail);
      }

      // Write only what actually changed. lastMovement/stale are refreshed
      // like the stage fields (they can flip back to fresh if a bill moves
      // again); detail/sponsor below are backfilled once only.
      const patch = {};
      for (const f of ["stage", "stageHouse", "originatingHouse", "isAct", "lastMovement", "stale"]) {
        if (f in fresh && fresh[f] !== issue[f]) patch[f] = fresh[f];
      }
      // Detail/sponsor are backfilled once, only when the ballot lacks them —
      // never overwritten, so a hand-edited value would survive.
      for (const f of ["detail", "sponsor"]) {
        if (fresh[f] && !issue[f]) patch[f] = fresh[f];
      }
      // stageOutcomes is an array, so compare by value, not by reference.
      // Rebuilt every refresh: a stage that was "in-progress" becomes
      // "passed"/"carried" with tallies once it is decided.
      if (fresh.stageOutcomes) {
        const before = JSON.stringify(issue.stageOutcomes || null);
        const after = JSON.stringify(fresh.stageOutcomes);
        if (before !== after) patch.stageOutcomes = fresh.stageOutcomes;
      }
      if (Object.keys(patch).length) {
        if (patch.stale === true) staleNew++;
        // Keep the log readable: stageOutcomes is a long array, summarise it.
        const logPatch = { ...patch };
        if (logPatch.stageOutcomes) logPatch.stageOutcomes = `[${logPatch.stageOutcomes.length} stages]`;
        if (CONFIG.dryRun) {
          console.log(`  DRY RUN would update ${issue.title}:`, JSON.stringify(logPatch));
        } else {
          await db.ref(`issues/${key}`).update(patch);
          console.log(`  Updated: ${issue.title} -> ${JSON.stringify(logPatch)}`);
        }
        updated++;
      }
    } catch (e) {
      failed++;
      console.log(`  (could not refresh ${issue.sourceId}: ${e.message.slice(0, 100)})`);
    }
    await sleep(300);
  }
  console.log(`Stage refresh: ${checked} checked, ${updated} changed, ${failed} failed, ${staleNew} newly flagged stale.`);
  console.log(`Stage outcomes (Ireland + UK): ${divStats.divisionQueries} division-day queries, ${divStats.divisionsFetched} divisions fetched, ${divStats.matched} stage vote(s) matched, ${divStats.ambiguousDropped} ambiguous match(es) dropped, ${divStats.memberVotes || 0} stage(s) with member votes for the heatmap${divStats.divisionDetailQueries ? ` (${divStats.divisionDetailQueries} Commons division detail call(s))` : ""}.`);
  return { checked, updated, failed, staleNew, ...divStats };
}

// ---------- Plain-English detail backfill ----------
// Older ballots were saved before plainDetail existed. Each live run
// writes it for up to MAX_PLAIN_BACKFILL of them (oldest first by sortKey),
// one cheap Gemini call per ballot, from the title + summary + legal
// detail already stored — no extra API fetch. Never overwrites an
// existing plainDetail, never touches anything else, and never runs in a
// dry run (db is null there, so this is only called with a live db).
async function backfillPlainDetail(db, existing) {
  const missing = Object.entries(existing)
    // Needs the stored legal text to work from; otherwise the AI would
    // be rewriting from the summary alone and could invent detail.
    .filter(([, i]) => i && i.sourceId && i.detail && !i.plainDetail)
    .sort((a, b) => ((a[1].sortKey || 0) - (b[1].sortKey || 0)));
  if (!missing.length || CONFIG.maxPlainBackfill === 0) return 0;
  const batch = missing.slice(0, CONFIG.maxPlainBackfill);
  console.log(`\nBackfilling plain-English detail for ${batch.length} existing ballot(s)...`);
  let done = 0;
  for (const [key, issue] of batch) {
    try {
      const bill = {
        title: issue.title || "",
        detail: issue.detail || "",
        text: issue.detail || "",
      };
      const plain = await agentPlainDetail(bill, issue.summary || "");
      if (plain) {
        await db.ref(`issues/${key}`).update({ plainDetail: plain });
        console.log(`  Plain detail added: ${issue.title}`);
        done++;
      } else {
        console.log(`  (no plain detail for ${issue.title} — left blank, will retry next run)`);
      }
    } catch (e) {
      console.log(`  (could not backfill ${issue.sourceId}: ${e.message.slice(0, 100)})`);
    }
    await sleep(500);
  }
  console.log(`Plain-detail backfill: ${done} of ${batch.length} written.`);
  return done;
}

// ---------- Topic-tag backfill ----------
// Older ballots were saved before topicTags existed. Each live run
// writes them for up to MAX_TAG_BACKFILL of them (oldest first by
// sortKey), one cheap Gemini call per ballot, from the title + summary +
// legal detail already stored — no extra API fetch. Never overwrites
// tags a ballot already has (an empty array counts as missing), never
// touches anything else, and never runs in a dry run (db is null there,
// so this is only called with a live db).
async function backfillTopicTags(db, existing) {
  const missing = Object.entries(existing)
    .filter(([, i]) => i && i.sourceId && (!i.topicTags || !i.topicTags.length))
    .sort((a, b) => ((a[1].sortKey || 0) - (b[1].sortKey || 0)));
  if (!missing.length || CONFIG.maxTagBackfill === 0) return 0;
  const batch = missing.slice(0, CONFIG.maxTagBackfill);
  console.log(`\nBackfilling topic tags for ${batch.length} existing ballot(s)...`);
  let done = 0;
  for (const [key, issue] of batch) {
    try {
      const bill = {
        title: issue.title || "",
        detail: issue.detail || "",
        text: issue.detail || "",
      };
      const tags = await agentTopicTags(bill, issue.summary || "");
      if (tags.length) {
        await db.ref(`issues/${key}`).update({ topicTags: tags });
        console.log(`  Topic tags added: ${issue.title} -> ${tags.join(", ")}`);
        done++;
      } else {
        console.log(`  (no usable topic tags for ${issue.title} — left blank, will retry next run)`);
      }
    } catch (e) {
      console.log(`  (could not backfill ${issue.sourceId}: ${e.message.slice(0, 100)})`);
    }
    await sleep(500);
  }
  console.log(`Topic-tag backfill: ${done} of ${batch.length} written.`);
  return done;
}

// ---------- main ----------

// ---------- one country pass ----------
// Processes one source's candidate bills: superseded check (Ireland
// only), the three agents, plainDetail, dedupe and save. `ctx` is the
// shared run state (db, seen sets, next sort key, enacted-Acts cache);
// `handlers` lets tests inject fake agents — real runs use the defaults.
// The MAX_BILLS cap applies to THIS country only, so in a "both" run
// Ireland cannot starve the UK or vice versa. Returns per-country counts.
async function processBills(source, bills, ctx, handlers = {}) {
  const summarise = handlers.summarise || agent1Summarise;
  const check = handlers.check || agent2Check;
  const writeBallot = handlers.writeBallot || agent3WriteBallot;
  const plainDetailFn = handlers.plainDetail || agentPlainDetail;
  const enrich = handlers.enrich || enrichUkBill;
  let added = 0;
  let skipped = 0;
  let supersededSkipped = 0;
  let errors = 0;
  let staleAdded = 0;
  for (let bill of bills) {
    if (added >= CONFIG.maxBills) break;
    if (ctx.seenSourceIds.has(bill.sourceId)) {
      console.log(`Skip (already a ballot): ${bill.title}`);
      continue;
    }
    console.log(`\nNew bill: ${bill.title}`);
    try {
      // Superseded check (Ireland only, before any AI summary work): is
      // this bill's substance already law under an Act passed since it
      // was introduced? A clear yes skips the bill; anything else keeps it.
      if (source === "ie" && ctx.enactedActs !== false) {
        if (ctx.enactedActs === null) {
          try {
            const since = bills.reduce((m, b) =>
              (!m || (b._introduced && b._introduced < m)) ? (b._introduced || m) : m, "");
            ctx.enactedActs = await fetchEnactedActsIe(since || "2025-01-01");
          } catch (e) {
            console.log(`  (could not fetch enacted Acts: ${e.message} — superseded check off, bills kept)`);
            ctx.enactedActs = false;
          }
        }
        if (ctx.enactedActs) {
          const sup = await checkSupersededIe(bill, ctx.enactedActs);
          if (sup.superseded) {
            console.log(`  Skip — superseded: already law via ${sup.act}. ${sup.reason}`);
            supersededSkipped++;
            continue;
          }
        }
      }
      if (source === "uk") bill = await enrich(bill);
      const draft = await summarise(bill);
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
      const checked = await check(bill, draft);
      await sleep(500);
      const ballot = await writeBallot(bill, checked);
      if (looksLikePlaceholder(ballot.summary)) {
        console.log("  Skip — the summary came back as a placeholder, not a real summary.");
        skipped++;
        continue;
      }

      // Plain-English detail for the panel (one cheap Gemini call; a
      // blank result is fine — the site falls back to the legal text).
      await sleep(500); // stay gentle on the free tiers
      const plainDetail = await plainDetailFn(bill, ballot.summary);

      const titleKey = ballot.title.toLowerCase().replace(/\s+/g, " ").trim();
      if (ctx.seenTitles.has(titleKey)) {
        console.log("  Skip — a ballot with this question already exists.");
        continue;
      }

      const record = {
        title: ballot.title,
        summary: ballot.summary,
        sortKey: ctx.nextSortKey.value,
        source: source === "ie" ? "Oireachtas" : source === "us" ? "US Congress" : "UK Parliament",
        sourceId: bill.sourceId,
        sourceUrl: bill.url || "",
        createdBy: "ai-updater",
        createdAt: Date.now(),
        // Bill-progress timeline fields. UK billType is a number (see the
        // Parliament /BillTypes list); Irish billType is a string,
        // "government" or "private-member" (see fetchIrishBills).
        stage: bill.stage || "",
        stageHouse: bill.stageHouse || "",
        originatingHouse: bill.originatingHouse || "",
        billType: (bill.billType === undefined || bill.billType === null) ? null : bill.billType,
        sourceCountry: source,
        isAct: !!bill.isAct,
        // Detail view fields. detail is the legal long title (kept in the
        // database for reference); plainDetail is what the panel shows.
        detail: bill.detail || "",
        plainDetail: plainDetail || "",
        sponsor: bill.sponsor || "",
        // "No movement" stale flag (computed from the feed when fetched).
        lastMovement: bill.lastMovement || "",
        stale: !!bill.stale,
        // Topic tags (AI-suggested, from the fixed list — see "Topic
        // tags" above). Saved only when Agent 3 returned usable ones;
        // a ballot without them is picked up by the tag backfill.
        topicTags: validateTopicTags(ballot.topics),
      };
      ctx.nextSortKey.value += 100;

      if (CONFIG.dryRun) {
        console.log("  DRY RUN ballot:", JSON.stringify(record, null, 2));
      } else {
        await ctx.db.ref("issues").push(record);
        console.log(`  Added to the ballot: ${record.title}`);
      }
      ctx.seenSourceIds.add(bill.sourceId);
      ctx.seenTitles.add(titleKey);
      if (record.stale) staleAdded++;
      added++;
    } catch (e) {
      // One bad bill (or one agent out of free quota) must not stop the rest.
      errors++;
      console.log(`  Skipped this bill: ${e.message}`);
    }
  }
  return { added, skipped, supersededSkipped, errors, staleAdded };
}

// ---------- main ----------

async function main() {
  // "both" = Ireland + UK in one run. An unknown value fails loudly
  // here, before any fetching, rather than silently doing nothing.
  const sources = resolveSources(CONFIG.billSource);
  console.log(
    `Voting App updater — source: ${sources.length > 1 ? sources.join(" + ") + " (both)" : sources[0]}, ` +
    `max new ballots: ${CONFIG.maxBills} per country` +
    (CONFIG.dryRun ? ", DRY RUN (nothing will be saved)" : "")
  );

  const db = CONFIG.dryRun ? null : initFirebase();

  // What is already on the ballot? Used to skip duplicates.
  let existing = {};
  if (db) {
    const snap = await db.ref("issues").once("value");
    existing = snap.val() || {};
  }
  const ctx = {
    db,
    seenSourceIds: new Set(
      Object.values(existing).map((i) => i && i.sourceId).filter(Boolean)
    ),
    seenTitles: new Set(
      Object.values(existing).map((i) =>
        ((i && i.title) || "").toLowerCase().replace(/\s+/g, " ").trim()
      )
    ),
    nextSortKey: {
      value: Math.max(0, ...Object.values(existing).map((i) => (i && i.sortKey) || 0)) + 100,
    },
    // Ireland only: the enacted Acts list, fetched once on first use and
    // shared by every candidate. null = not fetched yet, false = fetch
    // failed (check unavailable — every bill is kept, fail-open).
    enactedActs: null,
  };

  const totals = { added: 0, skipped: 0, supersededSkipped: 0, errors: 0, staleAdded: 0 };
  for (const source of sources) {
    const bills = await fetchNewBills(CONFIG.maxBills, source);
    console.log(`Fetched ${bills.length} candidate bill(s) to consider (${source}).`);
    const res = await processBills(source, bills, ctx);
    for (const k of Object.keys(totals)) totals[k] += res[k];
    console.log(
      `\n${source.toUpperCase()}: ${res.added} new ballot(s) ${CONFIG.dryRun ? "printed" : "added"}, ` +
      `${res.skipped} skipped (thin detail), ${res.supersededSkipped} skipped (superseded — already law), ` +
      `${res.errors} errored.`
    );
  }

  console.log(`\nDone. ${totals.added} new ballot(s) ${CONFIG.dryRun ? "printed" : "added"} in total.`);
  // Refresh stages on ballots that already exist. Failures here are logged but
  // never fail the run: the ballots are still correct, just a day behind.
  // The refresh covers both countries at once (it matches on the sourceId
  // prefix), so a "both" run refreshes IE + UK ballots in one pass; a
  // single-country run refreshes both too — the stage fields are shared.
  let staleRefreshed = 0;
  if (db && sources.some((s) => s === "uk" || s === "ie")) {
    try {
      const res = await refreshStages(db, existing);
      staleRefreshed = (res && res.staleNew) || 0;
    }
    catch (e) { console.log(`Stage refresh skipped: ${e.message}`); }
  }
  // Plain-English detail backfill for ballots saved before it existed.
  // Live runs only (db is null in a dry run, so this never writes then).
  let plainBackfilled = 0;
  if (db) {
    try {
      plainBackfilled = await backfillPlainDetail(db, existing);
    } catch (e) { console.log(`Plain-detail backfill skipped: ${e.message}`); }
  }
  // Topic-tag backfill for ballots saved before tags existed. Live runs
  // only, same shape as the plain-detail backfill above.
  let tagsBackfilled = 0;
  if (db) {
    try {
      tagsBackfilled = await backfillTopicTags(db, existing);
    } catch (e) { console.log(`Topic-tag backfill skipped: ${e.message}`); }
  }
  if (db) await admin.app().delete();
  console.log(`Summary: ${totals.added} added (${totals.staleAdded} flagged stale), ${totals.skipped} skipped (thin detail), ${totals.supersededSkipped} skipped (superseded — already law), ${totals.errors} errored, ${staleRefreshed} existing ballot(s) newly flagged stale, ${plainBackfilled} plain-English detail(s) backfilled, ${tagsBackfilled} topic tag set(s) backfilled.`);
  // Fail loudly if nothing worked, so GitHub emails you instead of showing a green tick.
  if (totals.added === 0 && totals.errors > 0) {
    throw new Error(`no ballots added and ${totals.errors} bill(s) errored — check API keys and quotas`);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`Updater failed: ${e.message}`);
    process.exit(1);
  });
}

// Exported so the stage-outcome logic can be tested and backfilled from a
// script without running a whole update (the backfill uses these directly).
module.exports = {
  resolveSources,
  processBills,
  fetchNewBills,
  fetchIrishBills,
  fetchUkBills,
  buildStageOutcomesIe,
  buildStageOutcomesUk,
  findStageDivision,
  findUkStageDivision,
  ukStageProg,
  ukStageRank,
  ukSponsorName,
  pickStageDebate,
  stageNameMatches,
  ieCurrentStage,
  ieHouseName,
  fetchJson,
  // v10: topic tags + member votes for the heatmap.
  TOPIC_TAGS,
  validateTopicTags,
  agentTopicTags,
  backfillTopicTags,
  fetchDailMemberMap,
  buildMemberVotesIe,
  normalizeConstituencyName,
  buildMemberVotesUk,
  fetchUkDivisionMembers,
};
