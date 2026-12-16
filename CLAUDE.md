# Auto.Sales

AI B2B sales agent for **RJ Enterprises** (consumer electronics wholesale). A buyer messages → Auto.Sales reads the requirement, checks the live stock list, prices it from the live price list, sends the quote to the owner for approval, then handles bargaining, order confirmation and follow-ups. Runs locally with a WhatsApp-style chat app. See README.md for the user guide.

## Commands

- `npm start` — server + chat app at http://localhost:3000 (PORT in `.env`)
- `npm test` — 24 tests (`node --test test/*.test.js`); they use temp copies of the Excel files (never the real ones), an in-memory DB and the rules brain (`AI_PROVIDER=rules`). Connector tests fake Telegram/Razorpay/WhatsApp with a mocked `fetch`.
- Node 22.5+ (uses built-in `node:sqlite`). Plain JavaScript ES modules, no build step.

## Hard rules (do not break)

1. **Owner approval gate:** nothing binding (quote, counter-offer) reaches a buyer unless the owner approved that exact quote version. `sendQuoteToBuyer()` in `src/flow/quotes.js` enforces this; keep it the only send path for quotes.
2. **The AI never calculates numbers.** Gemini only extracts intent/products/quantities and writes short free-form answers (answers containing digits are dropped). Stock, prices, discounts, GST and totals come from `src/pricing.js` and `src/inventory.js`. Money is integer paise.
3. **Never touch the Price List** (`data/price-list.xlsx`): read only, never written, never "corrected". `stockWriter.js` refuses its path; a test checks its bytes are unchanged after a sale.
4. **Stock is reserved only when the deal closes** (buyer confirms + details). Quotes do not hold stock. Available = Closing Stock − reserved orders. Reservation is atomic (`reserveForOrder()` in one transaction); if units were taken meanwhile, apologise politely and offer what is left.
5. **The Stock List is written only by "Mark sold"** (owner clicks it in Inventory): `recordSale()` in `src/catalog/stockWriter.js` adds the qty to that SKU's **Sales** cell only (Closing Stock formula recalculates), after a backup in `data/backups/`, and verifies no other cell changed before replacing the file. Never edit other cells, rows, columns or formatting; never invent or "fix" data.
6. **Re-check before sending:** approval re-reads price and stock; if anything changed, the owner must review again.
7. Gemini may only state facts listed in `rules.json → business.facts`; otherwise "the owner will confirm".
8. **Always respectful with customers:** polite, "please/thank you", Hinglish uses "aap/ji" (never tu/tum/bhai/yaar), never argue, pressure or joke at the customer; apologise when something goes wrong. A test scans replies for disrespectful words.
9. Secrets live only in `.env` (git-ignored). Never print or log keys; the connectors API never returns secret values.

## Layout

```
data/stock-list.xlsx, price-list.xlsx   owner's live lists (price list read-only; stock list only via Mark sold)
data/backups/                           stock list backup before every Mark sold (git-ignored)
data/rules.json                         slabs, negotiation steps, min margin, MOQ, timers, business info/facts, skill switches
src/server.js                           Express API, SSE events, static app
src/flow/conversation.js                buyer message → understand → merge → run steps → ask only what's missing
src/flow/quotes.js                      draft / approve / edit / reject quotes, confirm orders (the gate)
src/agent/brain.js, rulesBrain.js       Gemini understanding + rule-based fallback
src/catalog/files.js, match.js          flexible Excel/CSV readers, fuzzy product matching
src/inventory.js, pricing.js            available stock, reserve on deal close, mark sold / cancel; pricing engine
src/catalog/stockWriter.js              the only code that writes a file of the owner's (Sales cell of the Stock List)
src/scheduler/sweep.js                  expiry, owner reminders, buyer follow-ups, waitlist alerts (every 20 s)
src/skills.js                           skill registry; core skills always on, others toggled in rules.json
src/connectors/                         hub (index.js) + sales register, Telegram, email, Razorpay, WhatsApp
public/                                 WhatsApp-style UI (app.js), Skills & Connectors panel (connect.js)
test/                                   flow.test.js, connectors.test.js
```

## Conventions

- Buyer-facing text goes through `L(lang, en, hinglish)` in `src/flow/texts.js`; support English and Hinglish.
- New connectors: add a module in `src/connectors/` with `id, name, category, desc, fields, help, status(), start(), onEvent(ev), test()` and register it in `CONNECTORS` in `src/connectors/index.js`. Events: `message` (with id, channel, sender, kind), `order`, `order_synced`, `quote`.
- New optional skills: add to `SKILLS` in `src/skills.js` and gate the behaviour with `skillOn(id)`.
- Add or update a test in `test/` for every behaviour change; run `npm test` before finishing.

## Status

- AI: Google Gemini, model `gemini-3.5-flash-lite` (`gemini-2.5-flash` is no longer offered to new users; `gemini-3.5-flash` was too slow). Falls back to the rules brain on errors.
- Connected: Gemini, stock list, price list, SQLite, quote PDF, chat app, sales register.
- Built, waiting for the owner's keys: Telegram, email (SMTP), Razorpay, WhatsApp Business. Tested only against mocks so far.
- Not built yet: WhatsApp message templates for follow-ups after 24 h, Tally Prime, Zoho, Google Sheets, Instagram.
