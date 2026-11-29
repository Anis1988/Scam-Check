# Scam Check

Paste an email or text, or add a photo of a bill or a screenshot: get ✅ Looks safe, ⚠️ Suspicious or 🚨 Likely scam, with the reasons and what to do.

Checks: known scam patterns, links (look-alike brands, domain age via RDAP, shorteners, risky endings, Google Safe Browsing, and optional safety databases: OpenPhish, Spamhaus, VirusTotal, urlscan.io, PhishTank, IPQualityScore, AbuseIPDB), phone numbers (country, type, one-ring area codes), email sender (SPF/DKIM/DMARC, reply-to, mismatched links), and an AI analysis (Claude) for pictures, PDFs and unclear cases.

## Set up (Vercel)

1. Vercel → Add New → Project → import `Scam-Check` from GitHub → Deploy. Settings come from `vercel.json` (Vite, output `build`).
2. Project → Storage → Create → **Upstash for Redis** (free) → connect it to the project. It adds `KV_REST_API_URL` / `KV_REST_API_TOKEN` (results cache + daily AI count).
3. Project → Settings → Environment Variables:
   - `APP_ACCESS_TOKEN` (required): any long password; you type it once in the app.
   - `ANTHROPIC_API_KEY`: for the AI check (reads pictures/PDFs).
   - `GEMINI_API_KEY` (optional, free): from aistudio.google.com → Get API key. Lets you pick a Gemini model (free) in Settings → AI model; it then checks everything.
   - `GROQ_API_KEY`, `OPENROUTER_API_KEY` (optional, free): more free AIs to pick in Settings → AI model (console.groq.com, openrouter.ai).
   - The 🎬 Video and 🏢 Look up tabs use the model picked in Settings, with a live web search (Gemini: Google Search; Claude: its web search; Groq: Compound). OpenRouter can't search.
   - `AI_DAILY_LIMIT` (optional, default 5): most AI checks per day. Only a starting value: the app's Settings tab wins (AI model, daily limit or unlimited, effort and more are all set there).
   - `GOOGLE_SAFE_BROWSING_KEY` (optional, free): Google Cloud → enable "Safe Browsing API" → create an API key.
   - 🛡️ Safety databases (all optional; each is skipped without its key; free checks, never the AI; links are only looked up, never opened or sent for a scan; each source has a 3 s time limit and a failure never blocks a verdict; answers are cached in Redis to save the free allowances; Settings → Free checks has an on/off switch):
     - OpenPhish public feed and Spamhaus DBL (DNS): no key needed. `SPAMHAUS_DQS_KEY` (optional, free for personal use at spamhaus.com → Data Query Service): Spamhaus often refuses DNS questions from cloud servers like Vercel's; with the key it always answers.
     - `VIRUSTOTAL_API_KEY` (free, 500 lookups a day): virustotal.com → sign up → your avatar → API key. Website and link reports.
     - `URLSCAN_API_KEY` (free): urlscan.io → sign up → Settings & API → API key. Searches earlier scans marked malicious.
     - `PHISHTANK_APP_KEY` (free, if PhishTank's sign-up is open): phishtank.org → Developers → register an application.
     - `IPQS_API_KEY` (free, about 1,000 lookups a month): ipqualityscore.com → sign up → API key. Websites (only the address, never the full link), email senders, phone numbers.
     - `ABUSEIPDB_API_KEY` (free, 1,000 a day): abuseipdb.com → Account → API. Number addresses (IP) in links and the computer that sent an email.
     - `NUMVERIFY_API_KEY` (free, 100 a month): apilayer.com → Number Verification API → subscribe (free) → API key. Phone type and carrier.
     - `TWILIO_ACCOUNT_SID` + `TWILIO_AUTH_TOKEN` (paid, about 1 cent a number, kept 30 days): twilio.com → Console → Account info. Tells app (VoIP) numbers like Google Voice or TextNow from real lines; used instead of Numverify when set.
4. Deployments → ⋯ → Redeploy (so the new variables are used), open the site, enter the access code.

## Run it on your computer

Needs Node.js 22.

```bash
git clone https://github.com/Anis1988/Scam-Check.git
cd Scam-Check
npm install
cp .env.example .env.local   # then open .env.local and fill in your keys
npm run dev                  # http://localhost:5173
```

`npm run dev` runs the screens and the server functions (`api/`) together, no Vercel needed. Without Upstash keys in `.env.local`, the AI counter and ⭐ Saved are kept in a local file (`.local/store.json`).
