// Montclair Events Agent — powered by Google Gemini + Gmail

const LOCATION = "Montclair, NJ";
const RADIUS_MILES = 25;
const TIMEFRAME = "the upcoming Friday, Saturday, and Sunday";
const MAX_EVENTS = 55;
const CATEGORIES = [
  "Music & Nightlife",
  "Family & Kids",
  "Food, Drinks & Markets",
  "Arts, Culture & Community",
  "Outdoor & Nature",
];

// Free-tier model (Gemini 2.5 models are no longer available to this key)
const GEMINI_MODEL = "gemini-3.5-flash-lite";

// ─── Gemini helper: retries when the API is busy (429 / 5xx) ──────────────
async function callGemini(body, attempts = 4) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${process.env.GEMINI_API_KEY}`;

  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (response.ok) return data;

    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt >= attempts) {
      throw new Error("Gemini API error: " + JSON.stringify(data));
    }
    const waitSec = 15 * attempt;
    console.log(`⏳ Gemini returned ${response.status}, retrying in ${waitSec}s (attempt ${attempt}/${attempts})...`);
    await new Promise((r) => setTimeout(r, waitSec * 1000));
  }
}

// ─── Step 1: Download event listings straight from local sites ────────────
// (Gemini's Google Search tool is no longer free, so we fetch the listings
// ourselves and only use Gemini — free tier — to tidy and categorize them.)

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36";

// The upcoming Friday–Sunday as YYYY-MM-DD strings, in New Jersey time.
// If it's already Saturday or Sunday, use the current weekend.
function getWeekendRange() {
  const nyToday = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const today = new Date(nyToday + "T12:00:00Z");
  const day = today.getUTCDay(); // 0 = Sun … 6 = Sat
  const offsetToFriday = day === 6 ? -1 : day === 0 ? -2 : (5 - day);
  const friday = new Date(today);
  friday.setUTCDate(today.getUTCDate() + offsetToFriday);
  const sunday = new Date(friday);
  sunday.setUTCDate(friday.getUTCDate() + 2);
  const fmt = (d) => d.toISOString().slice(0, 10);
  return { start: fmt(friday), end: fmt(sunday) };
}

function decodeEntities(str = "") {
  return str
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function stripHtml(html = "", maxLen = 300) {
  const text = decodeEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
  return text.length > maxLen ? text.slice(0, maxLen) + "…" : text;
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { "User-Agent": BROWSER_UA } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

// Montclair Local (also covers Baristanet) — WordPress events feed
async function fetchMontclairLocal({ start, end }) {
  const url = `https://montclairlocal.news/wp-json/tribe/events/v1/events?per_page=100&start_date=${start}&end_date=${end}%2023:59:59`;
  const data = JSON.parse(await fetchText(url));
  return (data.events || []).map((e) => ({
    source: "Montclair Local",
    name: decodeEntities(e.title),
    start: e.start_date,
    end: e.end_date,
    allDay: e.all_day === true || e.all_day === "true",
    venue: [e.venue?.venue, e.venue?.address, e.venue?.city].filter(Boolean).map(decodeEntities).join(", "),
    cost: e.cost || null,
    categories: (e.categories || []).map((c) => decodeEntities(c.name)),
    description: stripHtml(e.description || e.excerpt),
    url: e.url,
  }));
}

// Montclair Public Library — LibCal RSS feed
async function fetchLibrary({ start, end }) {
  const xml = await fetchText("https://bccls.libcal.com/rss.php?iid=4518&m=month&cid=10306");
  const items = xml.match(/<item>[\s\S]*?<\/item>/g) || [];
  const tag = (item, name) => {
    const m = item.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
    return m ? decodeEntities(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, "")) : "";
  };
  const field = (desc, label) => {
    const m = desc.match(new RegExp(`<strong>${label}:</strong>\\s*([^<]+)`));
    return m ? m[1].trim() : "";
  };

  const events = [];
  for (const item of items) {
    const desc = tag(item, "description");
    const dateText = field(desc, "Date"); // e.g. "Saturday, December 5, 2026"
    const parsed = new Date(dateText.replace(/^\w+,\s*/, "") + " 12:00 UTC");
    if (isNaN(parsed)) continue;
    const isoDate = parsed.toISOString().slice(0, 10);
    if (isoDate < start || isoDate > end) continue;
    events.push({
      source: "Montclair Public Library",
      name: tag(item, "title"),
      start: `${isoDate} ${field(desc, "Time")}`.trim(),
      venue: field(desc, "Location") || "Montclair Public Library",
      cost: "Free",
      description: stripHtml(desc.replace(/<strong>(Date|Time|Location|Presenter|Campus|Categories):<\/strong>[^<]*/g, "")),
      url: tag(item, "link"),
    });
  }
  return events;
}

// Eventbrite — structured data on the search pages, New Jersey events only
async function fetchEventbrite({ start, end }) {
  const pages = [
    "https://www.eventbrite.com/d/nj--montclair/events--this-weekend/",
    "https://www.eventbrite.com/d/nj--essex-county/events--this-weekend/",
  ];
  const byUrl = new Map();
  for (const page of pages) {
    const html = await fetchText(page);
    const blocks = html.match(/<script[^>]*application\/ld\+json[^>]*>[\s\S]*?<\/script>/g) || [];
    for (const block of blocks) {
      let json;
      try { json = JSON.parse(block.replace(/^<script[^>]*>|<\/script>$/g, "")); } catch { continue; }
      if (json?.["@type"] !== "ItemList") continue;
      for (const { item: e } of json.itemListElement || []) {
        const addr = e?.location?.address || {};
        const date = (e?.startDate || "").slice(0, 10);
        if (addr.addressRegion !== "NJ" || date < start || date > end) continue;
        byUrl.set(e.url, {
          source: "Eventbrite",
          name: decodeEntities(e.name),
          start: e.startDate,
          venue: [e.location?.name, addr.streetAddress, addr.addressLocality].filter(Boolean).join(", "),
          description: stripHtml(e.description),
          url: e.url,
        });
      }
    }
  }
  return [...byUrl.values()];
}

async function scrapeEvents() {
  const range = getWeekendRange();
  console.log(`🔍 Downloading events for ${range.start} to ${range.end} around ${LOCATION} ...`);

  const sources = [
    ["Montclair Local", fetchMontclairLocal],
    ["Montclair Public Library", fetchLibrary],
    ["Eventbrite", fetchEventbrite],
  ];

  let listings = [];
  for (const [name, fn] of sources) {
    try {
      const found = await fn(range);
      console.log(`   • ${name}: ${found.length} events`);
      listings = listings.concat(found);
    } catch (err) {
      // One site being down shouldn't stop the whole newsletter
      console.log(`   ⚠️  ${name} failed: ${err.message}`);
    }
  }

  if (listings.length === 0) return [];
  return organizeEvents(listings.slice(0, 120));
}

// ─── Step 1a: Have Gemini tidy and categorize the downloaded listings ─────
async function organizeEvents(listings) {
  console.log(`🧠 Organizing ${listings.length} listings with Gemini...`);

  const prompt = `You are a local events editor for ${LOCATION}. Below are raw event listings downloaded from local websites for ${TIMEFRAME}.

Turn them into a clean list. Rules:
- Use ONLY events from the listings below. Do not invent events or details.
- Keep only events in or within ${RADIUS_MILES} miles of ${LOCATION}. Drop events that are farther away (e.g. South Jersey, the Jersey Shore, or out of state).
- Merge duplicates so each real-world event appears once.
- Keep at most ${MAX_EVENTS} events, preferring a good mix across categories.

For each event return:
- name
- date (e.g. "Friday, December 5")
- time (e.g. "2:00 PM" or "All day")
- venue (name and/or address)
- category (pick the closest from: ${CATEGORIES.join(", ")})
- description (1-2 sentences, based on the listing)
- url (the listing's url)
- isFree (true/false if known, otherwise null)
- isKidFriendly (true/false if relevant, otherwise null)

Return ONLY a JSON array.

Listings:
${JSON.stringify(listings, null, 1)}`;

  const data = await callGemini({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: "application/json" },
  });

  const raw = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
  const jsonMatch = raw.match(/\[[\s\S]*\]/);
  if (!jsonMatch) throw new Error("No JSON array found in response:\n" + raw);

  const events = JSON.parse(jsonMatch[0]);
  console.log(`✅ Found ${events.length} events`);
  return events;
}

// ─── Step 1b: Deduplicate events ──────────────────────────────────────────
function deduplicateEvents(events) {
  const seen = new Set();
  const unique = [];

  for (const event of events) {
    // Normalize name: lowercase, strip punctuation, collapse spaces
    const normalizedName = event.name
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, "")
      .replace(/\s+/g, " ")
      .trim();

    // Secondary key: venue + date (catches same event listed under slightly different names)
    const venueKey = (event.venue || "").toLowerCase().replace(/\s+/g, "").slice(0, 20);
    const dateKey = (event.date || "").toLowerCase().replace(/\s+/g, "");
    const nameDateKey = `${normalizedName}|${dateKey}`;
    const venueDateKey = `${venueKey}|${dateKey}`;

    if (!seen.has(nameDateKey) && !seen.has(venueDateKey)) {
      seen.add(nameDateKey);
      seen.add(venueDateKey);
      unique.push(event);
    }
  }

  const removed = events.length - unique.length;
  if (removed > 0) {
    console.log(`🧹 Removed ${removed} duplicate(s) — ${unique.length} unique events remaining`);
  } else {
    console.log(`✅ No duplicates found — ${unique.length} events`);
  }
  return unique;
}

// ─── Step 2: Compose the email as HTML for proper bold/bullet formatting ──
async function composeEmail(events) {
  console.log("✍️  Composing email digest...");

  const prompt = `Write a warm, friendly weekend events email digest for people who live in ${LOCATION}.

Events this weekend:
${JSON.stringify(events, null, 2)}

FORMAT RULES — follow these exactly:
- First line must be: Subject: [your subject line here]
- After the subject line, write the entire email body as clean HTML
- Start the body with: <p>Hey Falzons! 👋</p>
- Then include one short, funny, uplifting original quote about weekends, fun, or joy to get the reader excited — written in <p><em>"quote text"</em></p> tags. Make it lighthearted and a little silly, NOT a real quote from a known person — write an original line and do not attribute it to anyone real. If you want to attribute it, invent a playful fictional source (e.g. "— Anonymous Weekend Enthusiast" or "— Every Dog, Probably")
- Write a short 2-sentence upbeat intro in a <p> tag
- Then group ALL events by day of the week using <h2>Friday</h2>, <h2>Saturday</h2>, <h2>Sunday</h2> (only include a day heading if there's at least one event that day)
- Within each day, order events chronologically by time when possible
- Pick the 3 most exciting events overall (your "editor's picks") and prefix those specific list items with a ⭐ before the event name, wherever they fall within their day's list — do not move or group them separately
- For each event in a list item include: event name in <strong> tags, then time, venue, one sentence description, and URL as a clickable link if available
- Note Free 🆓 or Kid-friendly 👨‍👩‍👧 where relevant
- Each event should appear ONCE only — do not repeat any event
- End with: <p>See you out there! 🎉</p>
- Do NOT use markdown. Only output the Subject line and then clean HTML.`;

  const data = await callGemini({
    contents: [{ parts: [{ text: prompt }] }],
  });

  const email = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
  console.log("✅ Email composed");
  return email;
}

// ─── Step 3: Send via Gmail (Nodemailer) ──────────────────────────────────
async function sendEmail(emailText) {
  const nodemailer = require("nodemailer");

  const subjectMatch = emailText.match(/^Subject:\s*(.+)/m);
  const subject = subjectMatch
    ? subjectMatch[1].trim()
    : "🗓️ Your Montclair Weekend Events Digest";

  const htmlBody = emailText.replace(/^Subject:.*\n?/m, "").trim();

  const recipients = [
    process.env.TO_EMAIL,
    "patrickfalzon@gmail.com",
  ].filter(Boolean);

  console.log("📧 Sending email to:", recipients.join(", "));
  console.log("   Subject:", subject);

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD,
    },
  });

  const info = await transporter.sendMail({
    from: `"Montclair Events Agent" <${process.env.GMAIL_USER}>`,
    to: recipients.join(", "),
    subject,
    html: htmlBody,
  });

  console.log("✅ Email sent! Message ID:", info.messageId);
  return info;
}

// ─── Main ──────────────────────────────────────────────────────────────────
async function main() {
  try {
    const rawEvents = await scrapeEvents();
    const events = deduplicateEvents(rawEvents);

    if (events.length === 0) {
      console.log("⚠️  No events found this weekend — skipping email.");
      return;
    }

    const emailText = await composeEmail(events);
    await sendEmail(emailText);
    console.log("\n🎉 Weekend digest complete!");
  } catch (err) {
    console.error("❌ Agent failed:", err.message);
    process.exit(1);
  }
}

main();
