# LEL Staff Portal assistant

Stage 4 of the Sea Forest Hub requests (24 Nov 2026). This is a chat assistant for the Staff Portal. It answers questions from the Project's public data layers.

- **`src/`** is a small Cloudflare Worker.
  - It reads the public LEL layers that the portal pages already read without a token: Trial Headline, Emissions, Economics, OptiWeigh weights, ADG comparison, lick block usage and model assumptions.
  - It builds one compact data snapshot every 30 minutes.
  - It answers with Google Gemini (`gemini-3.5-flash`, set as `GEMINI_MODEL` in `wrangler.toml`) on Google's free tier. The key is the Cloudflare secret `GEMINI_API_KEY`; it never goes in GitHub or the page.
  - If the key isn't set, or Gemini fails or runs out of free questions, it falls back to the free Cloudflare Workers AI model (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`, set as `MODEL`). `/health` shows which one is in use (`"engine"`).
  - It is read-only. It never writes to ArcGIS.
- **`../staff-assistant-embed.html`** is the chat panel. Embed it in the Staff Portal home page with an iframe, like the other `*-embed.html` pages.

## Protection

The panel is on a public website, so the service guards against misuse in four ways:

- It only answers requests from the allowed page origin (`ALLOWED_ORIGINS` in `wrangler.toml`).
- It needs the shared **staff access code** (`STAFF_CODE`). Staff enter it once and the browser remembers it.
- It limits each IP address to 30 questions an hour. This is best effort.
- It cuts off long conversations. It keeps the last 12 messages and up to 2,000 characters per message.

Nothing is charged. The Gemini key is a free-tier key (no billing account linked), so Google stops answering at its free daily limit; the assistant then uses Cloudflare's free Workers AI allowance (10,000 "neurons" a day, roughly 40 questions). If both run out, staff see a "today's free limit" message. Gemini's free limit resets at midnight US Pacific time (7 pm Hobart in summer) and Cloudflare's at midnight UTC (11 am Hobart in summer).

On Google's free tier, Google may use questions and answers to improve its products, and its reviewers may read them. The assistant only sends data that is already public, plus what staff type, so staff should not type personal or confidential details. The panel says so. To stop this, link a billing account to the key's Google Cloud project (paid use is roughly 2 US cents a question; set a budget alert).

Check answers against the portal pages for anything important.

## One-off setup (TasFarmers)

1. **Cloudflare account.** Create a free account at dash.cloudflare.com in TasFarmers' name. Note the Account ID shown on the Workers page.
   - Create an API token with the "Edit Cloudflare Workers" template.
   - Open Workers & Pages once and choose a workers.dev subdomain.
2. **GitHub.** In this repository's Settings > Secrets and variables > Actions, add two secrets: `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
3. **First deploy.** Run Actions > "Staff assistant" > Run workflow > `deploy`. The log shows the Worker's address, for example `https://lel-staff-assistant.<name>.workers.dev`.
4. **Staff code.** In Cloudflare, go to Workers > lel-staff-assistant > Settings > Variables and Secrets. Add a secret named `STAFF_CODE`: a passphrase to share with staff.
5. **Panel.** Put the Worker's address in `ASSISTANT_URL` near the bottom of `staff-assistant-embed.html` and commit it.
   - Then add an iframe to the Staff Portal home page: `https://jonathanjones-tasfarmers.github.io/internal-portal/staff-assistant-embed.html`, about 700 px high.
6. **Check.** Open `<worker address>/health`. It should show `"ok": true` and today's date.
7. **Gemini key.** Sign in at aistudio.google.com with the TasFarmers Google account, choose **Get API key** > **Create API key** (a new project is fine; don't link billing for the free tier). Copy the key and add it in Cloudflare as a secret named `GEMINI_API_KEY` (same place as `STAFF_CODE`). No deploy is needed after adding a secret. `/health` should then show `"engine": "gemini"`.

## Day to day

- **Pull requests** that touch this folder run the tests and print the live data snapshot the assistant would answer from.
- **Deploy after a change:** Actions > "Staff assistant" > `deploy`.
- **Switch Gemini off:** delete `GEMINI_API_KEY` in Cloudflare; the assistant goes back to Workers AI only.
- **Change the Gemini model:** edit `GEMINI_MODEL` in `wrangler.toml` and deploy.
- **Change the staff code:** edit `STAFF_CODE` in Cloudflare. Staff are asked for the new code the next time they ask a question.
- **Tests:** `npm ci && npm test`. Live snapshot: `node scripts-snapshot.mjs`.

## Later: Producer Portals

Each producer must see only their own farm. Before the assistant can go into the Producer Portals, the Worker needs to check the person's ArcGIS sign-in and then filter the snapshot to their farm.
