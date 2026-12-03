/**
 * Voting App — automatic ballot updater (3 free AI agents)
 * ---------------------------------------------------------
 * Runs once a day in GitHub Actions (see .github/workflows/update-ballots.yml).
 * It never runs in the visitor's browser, so the API keys stay secret.
 *
 * Flow for each new bill:
 *   1. Fetch new bills (Irish Oireachtas by default; UK Parliament or
 *      US Congress optional — set BILL_SOURCE=uk or us)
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
 *   BILL_SOURCE       "ie" (default — Irish Oireachtas), "uk" or "us"
 *   MAX_BILLS_PER_RUN default 5 — keeps you well inside the free tiers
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
    .filter((b) => b.billTypeId === 1) // Government bills only (for now)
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
      // Detail view: the full long title, plain text. No sponsor in this feed.
      detail: b.longTitle || "",
      sponsor: "",
      // "No movement" stale flag, from the Bills API's lastUpdate.
      ...ukLastMovement(b),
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
      if (detail.longTitle) bill = { ...bill, detail: detail.longTitle };
      if (detail.originatingHouse) bill = { ...bill, originatingHouse: detail.originatingHouse };
      if (typeof detail.billTypeId === "number") bill = { ...bill, billType: detail.billTypeId };
      if (typeof detail.isAct === "boolean") bill = { ...bill, isAct: detail.isAct };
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

async function fetchNewBills(limit) {
  if (CONFIG.billSource === "us") return fetchUsBills(limit);
  if (CONFIG.billSource === "ie") return fetchIrishBills();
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
    ([, i]) => i && (/^uk-\d+$/.test(String(i.sourceId || "")) || /^ie-\d+-\d+$/.test(String(i.sourceId || ""))) && !i.isAct
  );
  if (!rows.length || CONFIG.maxStageRefresh === 0) return { checked: 0, updated: 0, failed: 0, staleNew: 0 };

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
        // Backfill the detail-view fields if this ballot does not have them yet.
        // (No sponsor in the UK feed.)
        if (detail.longTitle) fresh.detail = detail.longTitle;
        fresh.sponsor = "";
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
      if (Object.keys(patch).length) {
        if (patch.stale === true) staleNew++;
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
  console.log(`Stage refresh: ${checked} checked, ${updated} changed, ${failed} failed, ${staleNew} newly flagged stale.`);
  return { checked, updated, failed, staleNew };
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
  console.log(`Fetched ${bills.length} candidate bill(s) to consider.`);

  let added = 0;
  let skipped = 0;
  let supersededSkipped = 0;
  let errors = 0;
  let staleAdded = 0;
  // Ireland only: the enacted Acts list, fetched once on first use and
  // shared by every candidate. null = not fetched yet, false = fetch
  // failed (check unavailable — every bill is kept, fail-open).
  let enactedActs = null;
  for (let bill of bills) {
    if (added >= CONFIG.maxBills) break;
    if (seenSourceIds.has(bill.sourceId)) {
      console.log(`Skip (already a ballot): ${bill.title}`);
      continue;
    }
    console.log(`\nNew bill: ${bill.title}`);
    try {
      // Superseded check (Ireland only, before any AI summary work): is
      // this bill's substance already law under an Act passed since it
      // was introduced? A clear yes skips the bill; anything else keeps it.
      if (CONFIG.billSource === "ie" && enactedActs !== false) {
        if (enactedActs === null) {
          try {
            const since = bills.reduce((m, b) =>
              (!m || (b._introduced && b._introduced < m)) ? (b._introduced || m) : m, "");
            enactedActs = await fetchEnactedActsIe(since || "2025-01-01");
          } catch (e) {
            console.log(`  (could not fetch enacted Acts: ${e.message} — superseded check off, bills kept)`);
            enactedActs = false;
          }
        }
        if (enactedActs) {
          const sup = await checkSupersededIe(bill, enactedActs);
          if (sup.superseded) {
            console.log(`  Skip — superseded: already law via ${sup.act}. ${sup.reason}`);
            supersededSkipped++;
            continue;
          }
        }
      }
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

      // Plain-English detail for the panel (one cheap Gemini call; a
      // blank result is fine — the site falls back to the legal text).
      await sleep(500); // stay gentle on the free tiers
      const plainDetail = await agentPlainDetail(bill, ballot.summary);

      const titleKey = ballot.title.toLowerCase().replace(/\s+/g, " ").trim();
      if (seenTitles.has(titleKey)) {
        console.log("  Skip — a ballot with this question already exists.");
        continue;
      }

      const record = {
        title: ballot.title,
        summary: ballot.summary,
        sortKey: nextSortKey,
        source: CONFIG.billSource === "ie" ? "Oireachtas" : CONFIG.billSource === "us" ? "US Congress" : "UK Parliament",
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
        sourceCountry: CONFIG.billSource === "ie" ? "ie" : CONFIG.billSource === "us" ? "us" : "uk",
        isAct: !!bill.isAct,
        // Detail view fields. detail is the legal long title (kept in the
        // database for reference); plainDetail is what the panel shows.
        detail: bill.detail || "",
        plainDetail: plainDetail || "",
        sponsor: bill.sponsor || "",
        // "No movement" stale flag (computed from the feed when fetched).
        lastMovement: bill.lastMovement || "",
        stale: !!bill.stale,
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
      if (record.stale) staleAdded++;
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
  let staleRefreshed = 0;
  if (db && (CONFIG.billSource === "uk" || CONFIG.billSource === "ie")) {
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
  if (db) await admin.app().delete();
  console.log(`Summary: ${added} added (${staleAdded} flagged stale), ${skipped} skipped (thin detail), ${supersededSkipped} skipped (superseded — already law), ${errors} errored, ${staleRefreshed} existing ballot(s) newly flagged stale, ${plainBackfilled} plain-English detail(s) backfilled.`);
  // Fail loudly if nothing worked, so GitHub emails you instead of showing a green tick.
  if (added === 0 && errors > 0) {
    throw new Error(`no ballots added and ${errors} bill(s) errored — check API keys and quotas`);
  }
}

main().catch((e) => {
  console.error(`Updater failed: ${e.message}`);
  process.exit(1);
});
