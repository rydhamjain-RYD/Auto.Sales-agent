// Fuzzy product matching: buyer wording -> stock-list SKUs.
// "boat 141 earbuds" -> boAt Airdopes 141; "airdopes" -> asks 141 or 161.

const SYNONYMS = {
  earbuds: ['earbud', 'earbuds', 'tws', 'airpods', 'airdopes', 'buds', 'earphone', 'earphones', 'pods', 'earpods'],
  headphones: ['headphone', 'headphones', 'headset', 'headsets', 'over ear', 'on ear'],
  neckbands: ['neckband', 'neckbands', 'neck band', 'bullets'],
  smartwatches: ['smartwatch', 'smartwatches', 'smart watch', 'watch', 'watches'],
  'fitness bands': ['band', 'bands', 'fitness band', 'tracker'],
  trimmers: ['trimmer', 'trimmers', 'beard'],
  shavers: ['shaver', 'shavers', 'razor', 'oneblade'],
  'hair dryers': ['dryer', 'dryers', 'hair dryer', 'drier'],
  'hair straighteners': ['straightener', 'straighteners'],
  'bluetooth speakers': ['speaker', 'speakers', 'bluetooth speaker'],
  'power banks': ['power bank', 'powerbank', 'powerbanks', 'power banks'],
  'chargers & cables': ['charger', 'chargers', 'adapter', 'cable', 'cables', 'type c', 'lightning'],
};

const STOP = new Set(('a an the of for and with in on to me my we us our need needs want wants require required requirement ' +
  'please pls plz send share give price prices rate rates quote quotation qty quantity pcs pc piece pieces units unit nos no ' +
  'hai hain chahiye chaiye ka ki ke ko bhai sir ji kya hello hi hey available availability stock check do you have can i ' +
  'some kitna kitne kitni order buy model new').split(' '));

export const normText = (s) => String(s).toLowerCase()
  .replace(/₹/g, ' ').replace(/[()\[\],.:;!?/\\+"'’-]+/g, ' ').replace(/\s+/g, ' ').trim();

const tokens = (s) => normText(s).split(' ').filter((t) => t && !STOP.has(t));

function categoryHints(text) {
  const t = ` ${normText(text)} `;
  const hits = new Set();
  for (const [cat, words] of Object.entries(SYNONYMS)) {
    if (words.some((w) => t.includes(` ${w} `))) hits.add(cat);
  }
  return hits;
}

function itemTokens(item) {
  return new Set(tokens(`${item.name} ${item.brand} ${item.sku}`));
}

// Similarity of two words, tolerant of small typos ("airdops" ~ "airdopes").
function wordSim(a, b) {
  if (a === b) return 1;
  if (/\d/.test(a) || /\d/.test(b)) {
    // model numbers: "xm5" ~ "1000xm5", "20000" ~ "20000mah"; otherwise must match exactly
    const [s, l] = a.length <= b.length ? [a, b] : [b, a];
    return s.length >= 3 && /\d/.test(s) && (l.startsWith(s) || l.endsWith(s)) ? 0.9 : 0;
  }
  if (a.length >= 3 && b.startsWith(a)) return 0.85;
  if (b.length >= 3 && a.startsWith(b)) return 0.75;
  if (a.length < 4 || b.length < 4) return 0;
  const d = lev(a, b);
  const sim = 1 - d / Math.max(a.length, b.length);
  return sim >= 0.75 ? sim * 0.8 : 0;
}

function lev(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) {
    dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return dp[m][n];
}

export function scoreItem(query, item) {
  const q = tokens(query);
  if (!q.length) return 0;
  const it = [...itemTokens(item)];
  let hit = 0, weight = 0, numberMiss = false;
  for (const w of q) {
    const isNum = /\d/.test(w);
    const wgt = isNum ? 2 : 1;
    // ignore words that are just category words, they are handled by hints
    const best = Math.max(0, ...it.map((x) => wordSim(w, x)));
    const isCatWord = Object.values(SYNONYMS).some((ws) => ws.includes(w));
    if (isCatWord && best === 0) continue;
    weight += wgt;
    hit += best * wgt;
    if (isNum && best === 0 && /^\d{2,}$/.test(w)) numberMiss = true;
  }
  let score = weight ? hit / weight : 0;
  const hints = categoryHints(query);
  if (hints.size) {
    if (hints.has(item.category.toLowerCase())) score = score * 0.85 + 0.15 + (weight ? 0 : 0.3);
    else score *= 0.6;
  }
  if (numberMiss) score *= 0.5;
  return Math.min(1, score);
}

/**
 * Returns { best, candidates[], ambiguous }.
 * best is set only when one product clearly wins.
 */
export function matchProduct(query, items) {
  const scored = items.map((item) => ({ item, score: scoreItem(query, item) }))
    .filter((x) => x.score >= 0.3)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return { best: null, candidates: [], ambiguous: false, category: [...categoryHints(query)][0] || null };
  const [top, second] = scored;
  const clear = top.score >= 0.6 && (!second || top.score - second.score >= 0.12);
  return {
    best: clear ? top.item : null,
    candidates: scored.slice(0, 5).filter((x) => x.score >= top.score - 0.25).slice(0, 4).map((x) => ({ ...x.item, score: +x.score.toFixed(2) })),
    ambiguous: !clear,
    category: [...categoryHints(query)][0] || null,
  };
}

// Products the buyer's message might be about; given to the AI so it can pick exact SKUs.
export function shortlist(text, items, n = 25) {
  return items.map((item) => ({ item, score: scoreItem(text, item) }))
    .sort((a, b) => b.score - a.score).slice(0, n).map((x) => x.item);
}

export function alternatives(item, items, availableOf, n = 3) {
  return items
    .filter((x) => x.sku !== item.sku && x.category === item.category && availableOf(x.sku) > 0)
    .sort((a, b) => Math.abs((a.price?.priceExGst ?? 0) - (item.price?.priceExGst ?? 0)) - Math.abs((b.price?.priceExGst ?? 0) - (item.price?.priceExGst ?? 0)))
    .slice(0, n);
}
