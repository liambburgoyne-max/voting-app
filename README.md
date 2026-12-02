# Voting App — Automatic Ballot Updater

Three free AI agents that add new ballots to your voting site every day,
with no work from you. They run on GitHub Actions (free), never in the
visitor's browser — so the API keys stay secret.

**The 3 agents**

1. **Gemini Flash-Lite** — summarises each new bill in plain English
2. **Groq** (fallback: **OpenRouter** free model) — checks the summary is
   fair, neutral, jargon-free and at most 3 sentences; rewrites it if not
3. **Gemini Flash** — writes it as a ballot question ("Should...?")

If one agent hits its free limit, the next one takes over. A bill that is
already on the ballot is never added twice.

**Where bills come from:** the UK Parliament Bills API by default (free,
no key). Set `BILL_SOURCE` to `us` to use the US Congress API instead
(that one needs a free `CONGRESS_API_KEY` from api.congress.gov).

**Where ballots go:** `/issues` in your Firebase database
(`voting-app-5041a`), in the same shape your site already uses —
`title`, `summary`, `sortKey`. Your live site picks new issues up
straight away. No Netlify re-upload needed.

## Files — keep this exact layout in your GitHub repo

```
voting-app/                     <- your repo
  update-ballots.js             <- the updater script
  package.json                  <- tells GitHub to install Firebase
  README.md                     <- this file (optional in the repo)
  .github/
    workflows/
      update-ballots.yml        <- the daily schedule
  index.html                    <- your voting app (optional — only
                                   needed if Netlify deploys from here)
```

On your phone: in the repo tap **Add file > Upload files** for the loose
files, and **Add file > Create new file**, type the full name
`.github/workflows/update-ballots.yml`, and paste the workflow in —
GitHub creates the folders from the name.

## Setup — one time, about 10 minutes

**1. Get the free API keys**

- Gemini: aistudio.google.com → **Create API key**
- Groq: console.groq.com → **API Keys > Create API Key**
- OpenRouter: openrouter.ai → **Keys > Create Key** (optional backup)

**2. Get the Firebase service account**

Firebase Console → your project (`voting-app-5041a`) → gear icon →
**Project settings > Service accounts > Generate new private key**.
A JSON file downloads. Keep it private — it is full write access to
your database. You will paste its whole contents into one secret below.

**3. Add the secrets**

In the GitHub repo: **Settings > Secrets and variables > Actions >
New repository secret**, one at a time:

| Secret name | Value |
|---|---|
| `GEMINI_API_KEY` | your Gemini key |
| `GROQ_API_KEY` | your Groq key |
| `OPENROUTER_API_KEY` | your OpenRouter key (optional) |
| `FIREBASE_DATABASE_URL` | `https://voting-app-5041a-default-rtdb.firebaseio.com` |
| `FIREBASE_SERVICE_ACCOUNT` | the whole service-account JSON, pasted as-is |
| `CONGRESS_API_KEY` | only if you switch to US bills |

Never put any of these in the website HTML or in a file in the repo —
anyone could read them there and spend your free quota (or worse,
write to your database).

## Test it before you trust the schedule

1. In the repo, tap the **Actions** tab → **Update ballots daily** →
   **Run workflow**.
2. Leave **Dry run ticked** for the first run. It prints the ballots it
   *would* add and saves nothing.
3. Read the run log: each bill shows Agent 1's summary, any Agent 2
   rewrite, and the final ballot.
4. Happy with them? Run it again with **Dry run unticked**. Then open
   your live site — the new ballots should already be there.

After that it runs itself at **07:00 UTC every day**, adding at most
**5 new ballots per run** (change `MAX_BILLS_PER_RUN` in the workflow
file, or the input on a manual run).

## Cost

$0 at this scale. Gemini, Groq and OpenRouter free models, the UK
Parliament API, GitHub Actions and Firebase's free Spark plan all cover
a handful of bills a day. Votes cost nothing extra — the agents only
run when a *new bill* appears, not when someone votes.

## If something goes wrong

- **"GEMINI_API_KEY is not set"** — the secret name has a typo, or it was
  added under Variables instead of Secrets. Names must match the table
  exactly.
- **"FIREBASE_SERVICE_ACCOUNT is not valid JSON"** — re-paste the whole
  downloaded key file, including the outer `{ }`, as one secret.
- **A run adds 0 ballots** — usually good news: every recent bill is
  already on the ballot, so they were all skipped as duplicates.
- **Agent 2 skipped** — neither Groq nor OpenRouter key is set. The
  updater still works; summaries just go unchecked.
- **Want to stop it** — Actions tab → the workflow → **··· > Disable
  workflow**. Nothing is deleted; your site keeps working as it is.
