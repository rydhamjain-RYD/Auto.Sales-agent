# Auto.Sales

The AI sales agent for **RJ Enterprises**. A buyer messages, and Auto.Sales reads the requirement, checks your **live Stock List**, prices it from your **live Price List**, sends the quotation to **you for approval**, then handles bargaining, order confirmation and follow-ups.

Everything runs on your PC, in a WhatsApp-style chat app. No WhatsApp API is needed.

![How Auto.Sales works: buyer message → AI reads it → live stock check → price in code → owner approves → quotation PDF → buyer says yes → order confirmed](docs/auto-sales-flowchart.png)

## Run it

Needs Node.js 22.5 or newer.

```powershell
npm install
npm start
```

Open http://localhost:3000.

- **Left:** buyer chats. Click **＋** to add a buyer.
- **Middle:** the buyer conversation. You type **as the buyer**. Switch the box to "as Owner" to reply personally.
- **Right:** **Auto.Sales Admin**, your owner chat. Quote cards with **Approve & send / Apply edits / Reject**, hand-offs, new orders, reminders. Type `stock airdopes` or `price jbl go 3` for a quick lookup.
- **📦 Inventory:** live stock, held units, confirmed orders, waitlist.

## Free AI: Google Gemini

1. Get a free key at https://aistudio.google.com/apikey
2. Open `.env` and set `GEMINI_API_KEY=your-key`
3. Restart `npm start`. The top bar shows **AI: Gemini**.

Without a key, or when Gemini's free daily limit runs out, Auto.Sales switches automatically to its **built-in rule-based reader**. That reader handles clear English and Hinglish messages. Gemini adds free-form understanding: any phrasing, typos, Hindi, and general questions.

Note: on the free tier Google may use your prompts to improve its models, and there are per-minute and per-day limits. For real customers, use a paid key. The model can be changed with `GEMINI_MODEL` in `.env`.

The AI only **understands** messages. It never invents stock, prices or totals; code computes those from your files.

## Your files

The stock and price lists are **not in this repository** (they contain unit costs). After cloning, copy your own `stock-list.xlsx` and `price-list.xlsx` into `data/`. The tests need them too.

| File | What Auto.Sales reads |
|---|---|
| `data/stock-list.xlsx` | SKU, Product, Category, Brand, **Closing Stock**, Unit Cost |
| `data/price-list.xlsx` | **GST rate** (top rows), SKU, **Price excl. GST**, Unit Cost |
| `data/rules.json` | Bulk slabs, negotiation steps, minimum margin, MOQ, timers, business name |

- **Live:** the files are read again on every check. Save a change in Excel and the next message uses it. Before a quote is sent, Auto.Sales re-checks the price and stock. If anything changed, it asks you to review again.
- **Price List: never edited.** Auto.Sales only reads it.
- **Stock List: only the Sales column, only when you say so.** When a deal closes, the stock is **Reserved** for that buyer (shown in Inventory). Click **Mark sold** and Auto.Sales adds the quantity to that product's **Sales** cell; your Closing Stock formula recalculates. A backup is saved in `data/backups/` first, and the update is cancelled if any other cell would change. **Cancel** frees a reservation without touching any file. Close the file in Excel before clicking Mark sold.
- Column names are matched flexibly, so similar headers work too.

## How a sale flows

1. **Smart intake.** Auto.Sales reads everything in the message (several products, quantities, GSTIN, address) and asks only for what is missing. For example, "Need 20 boAt Airdopes 141 and 5 JBL Go 3, send price" goes straight to a quote with no questions.
2. **Product match.** Typos and short names are understood. If a name fits more than one product ("airdopes"), the buyer gets a numbered list to pick from.
3. **Live stock.** If there is not enough, Auto.Sales offers the units in stock and puts the rest on the waitlist. If the product is out of stock, it suggests similar items or adds the buyer to the waitlist.
4. **Stock is reserved only when the deal closes.** Quotes don't hold stock; if two buyers want the last units, the first to confirm gets them and the other gets a polite apology with alternatives.
5. **Pricing in code:** price excl. GST → bulk slab → your edits → extra discount → GST → round off.
6. **Owner approval.** Nothing binding reaches the buyer until you approve it. You can edit any rate or the discount first.
7. **Negotiation.** Counter-offers follow `negotiation.steps` (2% → 4% → 5%). They never go below cost + `minMarginOverCostPct`. Each counter needs your approval. A buyer who keeps pushing after the final offer is handed to you.
8. **Confirmation.** Auto.Sales collects the firm name, GSTIN and delivery address, then confirms the order. It remembers returning buyers.
9. **Follow-ups.** You get a reminder if an approval waits too long. The buyer gets one nudge if they go quiet. Expired quotes release their stock. Waitlisted buyers are told when stock comes back.
10. **Hand-off.** "Talk to owner", or a message Auto.Sales cannot understand, pauses the bot and alerts you. Use **Resume Auto.Sales** when you are done.

## Skills & Connectors

Click **🧩 Skills & Connectors** in the top bar.

**Connectors** (paste keys there and click **Save & connect**; they are stored in `.env`, never shown again in the browser):

| Connector | What it does | Needs |
|---|---|---|
| Google Gemini AI | Understands buyer messages | Free key (connected) |
| Stock List / Price List | Live stock and prices | Your Excel files (connected) |
| Database, Quotation PDF, Chat app | Built in | Nothing (connected) |
| Sales register (Excel) | `data/exports/sales-register.xlsx` updated after every order | Nothing (connected) |
| Desktop alerts | Pop-up when a quote needs approval | Click "Turn on" once per browser |
| Telegram | Quote cards with Approve / Reject on your phone, all alerts | Free bot token from @BotFather, then send the pairing code |
| Email (SMTP) | New orders (with PDF), hand-offs, reminders to your inbox | SMTP login, e.g. Gmail app password |
| Razorpay | Payment link for the order total after confirmation | Key ID + secret (start with test keys) |
| WhatsApp Business | Real buyers on WhatsApp, quotes as PDF | Meta app keys + a public https URL (tunnel) |

Coming later: Tally Prime, Zoho Books/Inventory, Google Sheets, Instagram DMs.

**Skills**: 10 core skills run the sales flow and are always on. These can be switched on/off: Negotiate, Suggest alternatives, Back-in-stock alerts, Buyer follow-ups, Owner reminders, Remember buyers, Answer general questions, Payment link, Sales register.

To let Gemini answer common questions, add facts to `business.facts` in `data/rules.json`, e.g. `"We deliver across Maharashtra in 2-3 days"`. It states nothing else.

## Commands

```powershell
npm test       # 24 tests; Telegram/Razorpay/WhatsApp are simulated, your files are copied
```

**Reset demo** in the top bar deletes all chats, quotes and orders. Your Excel files are not touched.
