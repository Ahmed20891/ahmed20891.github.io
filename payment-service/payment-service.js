/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  AL SALAMA ACADEMY — MOYASAR INSTALLMENT PAYMENT SERVICE
 * ─────────────────────────────────────────────────────────────────────────────
 *  Runs inside the certificate service (same process / port) and talks to Jira
 *  and Moyasar directly — no Jira Automation rules.
 *
 *  Every training is paid in MONTHLY INSTALLMENTS:
 *    • installments = Training Duration In Months, amount = Total Training Cost
 *      split evenly (25% off when a relative works at the hospital), price is
 *      locked when installment 1 is created
 *    • installment 1 → link as soon as the ticket is in "Waiting for Payment";
 *      paying it moves the ticket to "Paid"
 *    • month 1 = the 1st of the month nearest to that payment (paid 1–15 → this
 *      month, 16–31 → next month); installment k is due on the 1st of month k
 *    • each next link is sent 7 days before its due date, ONE link at a time,
 *      always in the "Payment Link" field (replaced every month)
 *    • reminders every 48 h from the due date (09:00 Riyadh) → due + 7 days
 *      grace + 3 days → "Payment Overdue" → due + 30 days → "Training Suspended"
 *    • any Done-category status stops billing (except Failed Payment / Clearance)
 *  Every step: email card (trainee + CC) + public comment, and the ticket's
 *  "Installments Paid", "Amount Paid", "Payment Status Label" (and optionally
 *  "Total after discount") fields are kept up to date.
 *
 *  Also emails the trainee when a ticket enters "Documents Submission".
 *
 *  Payment results arrive by webhook (instant) and/or by polling Moyasar.
 *  Nothing is trusted from the webhook body: the payment is re-fetched with the
 *  secret key and its amount / currency compared with the stored invoice.
 *
 *  Wire-up (certificate-server.js):
 *      const payments = require("./payment-service");
 *      payments.mount(app);          // after app.use(express.json())
 *      payments.start();             // inside start()
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fs     = require("fs");
const path   = require("path");
const crypto = require("crypto");
const emails = require("./payment-emails");

// ─── CONFIG ───────────────────────────────────────────────────────────────────
const env  = (k, d = "") => (process.env[k] ?? d).toString().trim();
const flag = (k, d) => env(k, d).toLowerCase() !== "false";
const num  = (k, d) => parseFloat(env(k, String(d)));
const list = (k, d) => env(k, d).split(",").map(s => s.trim()).filter(Boolean);

const JIRA_BASE_URL = env("JIRA_BASE_URL");
const JIRA_AUTH     = "Basic " + Buffer.from(`${env("JIRA_EMAIL")}:${env("JIRA_API_TOKEN")}`).toString("base64");

const PAY_ENABLED      = flag("PAY_ENABLED", "true");
const PAY_DRY_RUN      = env("PAY_DRY_RUN", "false").toLowerCase() === "true";  // true → logs only, changes nothing
const PAY_PROJECT_KEY  = env("PAY_PROJECT_KEY", "ASAC");
const PAY_REQUEST_TYPE = env("PAY_REQUEST_TYPE", "Trainee Requests");          // matched case-insensitively
const POLL_INTERVAL    = num("PAY_POLL_INTERVAL_MINUTES", 2) * 60 * 1000;

// Workflow statuses (exact names)
const STATUS_WAITING   = env("PAY_STATUS_WAITING",   "Waiting for Payment");
const STATUS_PAID      = env("PAY_STATUS_PAID",      "Paid");
const STATUS_FAILED    = env("PAY_STATUS_FAILED",    "Failed Payment");
const STATUS_TRAINING  = env("PAY_STATUS_TRAINING",  "Training In Progress");
const STATUS_OVERDUE   = env("PAY_STATUS_OVERDUE",   "Payment Overdue");
const STATUS_SUSPENDED = env("PAY_STATUS_SUSPENDED", "Training Suspended");
// Done-category statuses that do NOT stop billing
const STOP_EXCLUDE     = list("PAY_STOP_EXCLUDE_STATUSES", "Failed Payment,Clearance").map(s => s.toLowerCase());

// Jira fields
const CF_TOTAL_COST    = env("PAY_CF_TOTAL_COST",    "customfield_14618");  // Total Training Cost (formula)
const CF_DURATION      = env("PAY_CF_DURATION",      "customfield_13453");  // Training Duration In Months
const CF_RELATIVE      = env("PAY_CF_RELATIVE",      "customfield_13456");  // Relative working at the hospital?
const CF_TRAINEE_NAME  = env("PAY_CF_TRAINEE_NAME",  "customfield_13434");
const CF_TRAINEE_ID    = env("PAY_CF_TRAINEE_ID",    "customfield_13457");
const CF_INVOICE_URL   = env("PAY_CF_INVOICE_URL",   "customfield_14189");  // Payment Link (URL)
const CF_PROGRESS      = env("PAY_CF_PROGRESS",      "customfield_14661");  // Installments Paid (read-only text)
const CF_AMOUNT_PAID   = env("PAY_CF_AMOUNT_PAID",   "customfield_14662");  // Amount Paid (read-only text)
const CF_DISCOUNTED    = env("PAY_CF_TOTAL_AFTER_DISCOUNT");                // Total after discount (read-only text); blank = off
const CF_STATUS_LABELS = env("PAY_CF_STATUS_LABELS", "customfield_14660");  // Payment Status Label (labels)
const CF_CONTACT_EMAIL = env("CF_CONTACT_EMAIL");                           // optional, same as certificate service
const CF_REQUEST_TYPE  = "customfield_10010";

// Pricing
const RELATIVE_YES   = env("PAY_RELATIVE_YES_VALUE", "Yes");
const DISCOUNT_PCT   = num("PAY_RELATIVE_DISCOUNT_PCT", 25);
const VAT_RATE       = num("PAY_VAT_RATE", 15);                             // prices already include VAT

// Schedule (days, Riyadh calendar)
const SEND_DAYS_BEFORE   = num("PAY_SEND_DAYS_BEFORE_DUE", 7);
const GRACE_DAYS         = num("PAY_GRACE_DAYS", 7);
const OVERDUE_AFTER      = num("PAY_OVERDUE_AFTER_GRACE_DAYS", 3);
const SUSPEND_AFTER_DAYS = num("PAY_SUSPEND_AFTER_DAYS", 30);               // counted from the due date
const REMIND_EVERY_DAYS  = num("PAY_REMINDER_EVERY_DAYS", 2);
const DAILY_HOUR         = num("PAY_DAILY_HOUR", 9);                        // reminders / new links go out at 09:00
const TZ_OFFSET_MIN      = num("PAY_TZ_OFFSET_MINUTES", 180);               // Asia/Riyadh = UTC+3, no DST
const MONTH_ROUND_DAY    = num("PAY_MONTH_ROUND_DAY", 15);                  // paid on/before the 15th → this month

// Behaviour
const ON_FAILED      = env("PAY_ON_FAILED", "manual").toLowerCase();       // installment 1 only: transition | manual
const PUBLIC_COMMENT = flag("PAY_PUBLIC_COMMENT", "true");

// Documents Submission email
const DOCS_STATUS  = env("PAY_DOCS_STATUS", "Documents Submission");      // blank = off
const DOCS_NAME_EN = env("PAY_DOCS_NAME_EN", "Health Checkup Report");
const DOCS_NAME_AR = env("PAY_DOCS_NAME_AR", "تقرير الفحص الطبي");

// Moyasar
const MOYASAR_API        = env("MOYASAR_API_URL", "https://api.moyasar.com/v1");
const MOYASAR_SECRET_KEY = env("MOYASAR_SECRET_KEY");
const MOYASAR_WH_SECRET  = env("MOYASAR_WEBHOOK_SECRET");
const PAY_CURRENCY       = env("PAY_CURRENCY", "SAR");
const PAY_SUCCESS_URL    = env("PAY_SUCCESS_URL");
const PAY_BACK_URL       = env("PAY_BACK_URL");
const PAY_INVOICE_DAYS   = num("PAY_INVOICE_EXPIRY_DAYS", 60);              // a link stays valid until paid; safety net only
const PAY_API_KEY        = env("PAY_API_KEY") || env("CERT_API_KEY");
const PAY_DESC_PREFIX    = env("PAY_DESCRIPTION_PREFIX", "Alsalama Academy training fee");

const MOYASAR_AUTH = "Basic " + Buffer.from(`${MOYASAR_SECRET_KEY}:`).toString("base64");
const TEST_MODE    = MOYASAR_SECRET_KEY.startsWith("sk_test_");

// Values the service writes to "Payment Status Label". Any other label on that
// field is left alone; "pay_remaining" is a request from staff (see below).
const LABEL = {
  discount:     "discount_applied",
  due:          "installment_due",
  upToDate:     "payment_up_to_date",
  overdue:      "payment_overdue",
  suspended:    "training_suspended",
  fullyPaid:    "fully_paid",
  stopped:      "billing_stopped",
  payRemaining: "pay_remaining",
};
const MANAGED_LABELS = new Set(Object.values(LABEL));

// ─── TIME (Riyadh calendar days as "YYYY-MM-DD") ──────────────────────────────
const DAY = 864e5;
let clock = () => Date.now();
const localDate   = (ms = clock()) => new Date(ms + TZ_OFFSET_MIN * 60000).toISOString().slice(0, 10);
const localHour   = (ms = clock()) => new Date(ms + TZ_OFFSET_MIN * 60000).getUTCHours();
const today       = () => localDate();
const nowIso      = () => new Date(clock()).toISOString();
const addDays     = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);
function addMonths(firstOfMonth, n) {
  const [y, m] = firstOfMonth.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 10);
}
function anchorFor(ms) {
  const d = localDate(ms);
  const first = `${d.slice(0, 8)}01`;
  return Number(d.slice(8)) <= MONTH_ROUND_DAY ? first : addMonths(first, 1);
}
const dateEn = d => d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB",
  { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" }) : "";
const dateAr = d => d ? new Intl.DateTimeFormat("ar-u-ca-gregory-nu-latn",
  { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${d}T00:00:00Z`)) : "";
const dateBoth = d => d ? [dateEn(d), dateAr(d)] : "";

// ─── MONEY ────────────────────────────────────────────────────────────────────
function toMinorUnits(raw) {                        // 1,500.50 / "1500 SAR" → 150050 halalas
  if (raw == null || raw === "") return null;
  const n = typeof raw === "number" ? raw : parseFloat(String(raw).replace(/[^\d.]/g, ""));
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n * 100);
}
const money = minor => (minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmt   = (minor, cur = PAY_CURRENCY) => `${money(minor)} ${cur}`;
const fmtAr = minor => `${money(minor)} ريال`;
const sum   = a => a.reduce((s, x) => s + x, 0);

// ─── DB (JSON file, atomic write) ─────────────────────────────────────────────
//  invoices[id] = { issueKey, amount, currency, url, status, installments:[n], kind, … }
//  plans[key]   = { months, total, discountPct, anchor, state, installments:[…], … }
//  events[id]   = webhook de-duplication · notices[key] = one-off emails sent
//  meta         = { lastDailyRun }
const DB_PATH = path.resolve(__dirname, env("PAY_DB_PATH", "payments-db.json"));

function loadDb() {
  if (!fs.existsSync(DB_PATH)) return { invoices: {}, events: {}, plans: {}, notices: {}, meta: {} };
  // A file that exists but cannot be parsed must stop the service — never
  // silently start from an empty database and lose the schedules.
  const db = JSON.parse(fs.readFileSync(DB_PATH, "utf8"));
  return {
    invoices: db.invoices || {}, events: db.events || {}, plans: db.plans || {},
    notices: db.notices || {}, meta: db.meta || {},
  };
}
function saveDb(db) {
  const cutoff = clock() - 30 * DAY;
  for (const [id, at] of Object.entries(db.events)) if (Date.parse(at) < cutoff) delete db.events[id];
  const tmp = DB_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), "utf8");
  fs.renameSync(tmp, DB_PATH);
}
// All writes go through here and are synchronous: load → change → save.
function mutate(fn) { const db = loadDb(); const r = fn(db); saveDb(db); return r; }
const getPlan = key => loadDb().plans[key] || null;
function mutatePlan(key, fn) {
  return mutate(db => {
    const p = db.plans[key];
    fn(p, db);
    p.updatedAt = nowIso();
    return JSON.parse(JSON.stringify(p));
  });
}
const setInvoice = (id, patch) => mutate(db => {
  if (db.invoices[id]) Object.assign(db.invoices[id], patch, { updatedAt: nowIso() });
});

// One operation per ticket at a time — poll, daily job and webhook can race.
const locks = new Map();
async function withLock(key, fn) {
  while (locks.has(key)) await locks.get(key).catch(() => {});
  const p = (async () => fn())();
  locks.set(key, p);
  try { return await p; } finally { locks.delete(key); }
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────
const log  = (...a) => console.log("[Pay]", ...a);
const warn = (...a) => console.warn("[Pay] ⚠️ ", ...a);
const once = new Set();                            // per-process "tell only once"
const firstTime = k => (once.has(k) ? false : (once.add(k), true));

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a || "")).digest();
  const hb = crypto.createHash("sha256").update(String(b || "")).digest();
  return crypto.timingSafeEqual(ha, hb) && !!a && !!b;
}
function readText(fields, id) {
  const v = fields?.[id];
  if (v == null) return "";
  if (typeof v === "string" || typeof v === "number") return String(v).trim();
  return String(v.value || v.name || v.displayName || "").trim();
}
const requestTypeName = f => String(f?.[CF_REQUEST_TYPE]?.requestType?.name || "");
const portalLink      = f => f?.[CF_REQUEST_TYPE]?._links?.web || "";
const statusOf        = issue => issue?.fields?.status?.name || "";
const isStatus        = (issue, name) => statusOf(issue).toLowerCase() === name.toLowerCase();
const isPaidPayment   = p => p && (p.status === "paid" || p.status === "captured");
const EMAIL_RE        = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const instLabel   = (nums, total) => nums.length === 1 ? `${nums[0]} of ${total}` : `${nums[0]}–${nums[nums.length - 1]} of ${total}`;
const instLabelAr = (nums, total) => nums.length === 1 ? `${nums[0]} من ${total}` : `${nums[0]}–${nums[nums.length - 1]} من ${total}`;

// ─── MOYASAR API ──────────────────────────────────────────────────────────────
async function moyasar(method, route, body) {
  const res = await fetch(`${MOYASAR_API}${route}`, {
    method,
    headers: { Authorization: MOYASAR_AUTH, Accept: "application/json",
               ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`Moyasar ${method} ${route} → HTTP ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// ─── JIRA API ─────────────────────────────────────────────────────────────────
async function jira(method, route, body) {
  const res = await fetch(`${JIRA_BASE_URL}${route}`, {
    method,
    headers: { Authorization: JIRA_AUTH, Accept: "application/json",
               ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const err = new Error(`Jira ${method} ${route} → HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

const ISSUE_FIELDS = [
  "summary", "status", "reporter", "statuscategorychangedate", CF_REQUEST_TYPE,
  CF_TOTAL_COST, CF_DURATION, CF_RELATIVE, CF_TRAINEE_NAME, CF_TRAINEE_ID,
  CF_INVOICE_URL, CF_PROGRESS, CF_AMOUNT_PAID, CF_DISCOUNTED, CF_STATUS_LABELS, CF_CONTACT_EMAIL,
].filter(Boolean).join(",");

const getIssue = key => jira("GET", `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${ISSUE_FIELDS}`);

async function searchIssues(jqlWhere) {
  const jql = `project = "${PAY_PROJECT_KEY}" AND ${jqlWhere} ORDER BY created ASC`;
  const out = [];
  let token;
  do {
    const qs = new URLSearchParams({ jql, maxResults: "100", fields: ISSUE_FIELDS });
    if (token) qs.set("nextPageToken", token);
    const page = await jira("GET", `/rest/api/3/search/jql?${qs}`);
    out.push(...(page.issues || []));
    token = page.nextPageToken;
  } while (token);
  const wanted = PAY_REQUEST_TYPE.toLowerCase();
  return out.filter(i => !wanted || requestTypeName(i.fields).toLowerCase().includes(wanted));
}

// Transition by TARGET STATUS NAME, so workflow transition ids can change freely.
async function transitionTo(issueKey, statusName) {
  const { transitions = [] } = await jira("GET", `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`);
  const t = transitions.find(t => t.to?.name?.toLowerCase() === statusName.toLowerCase())
         || transitions.find(t => t.name?.toLowerCase() === statusName.toLowerCase());
  if (!t) {
    throw new Error(`No transition to "${statusName}" available on ${issueKey} ` +
                    `(available: ${transitions.map(t => `${t.name}→${t.to?.name}`).join(", ") || "none"})`);
  }
  if (PAY_DRY_RUN) { log(`[dry-run] would transition ${issueKey} via "${t.name}" → ${statusName}`); return; }
  await jira("POST", `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`, { transition: { id: t.id } });
  log(`✅ ${issueKey} → ${statusName}`);
}
// Same, but a missing transition becomes an internal note instead of an error.
async function tryTransition(issueKey, statusName, why) {
  try { await transitionTo(issueKey, statusName); return true; }
  catch (e) {
    warn(e.message);
    await comment(issueKey, `⚠️ ${why}, but the request could not be moved to "${statusName}" automatically ` +
                            `— ${e.message}. Please move it manually.`);
    return false;
  }
}

async function comment(issueKey, text, isPublic = false) {
  if (PAY_DRY_RUN) { log(`[dry-run] ${isPublic ? "public" : "internal"} comment on ${issueKey}: ${text.split("\n")[0]}`); return; }
  try {
    await jira("POST", `/rest/servicedeskapi/request/${encodeURIComponent(issueKey)}/comment`,
               { body: text, public: isPublic });
  } catch (e) {
    warn(`comment on ${issueKey} failed: ${e.message}`);
  }
}

async function updateField(issueKey, fieldId, value) {
  if (!fieldId || PAY_DRY_RUN) return;
  try {
    await jira("PUT", `/rest/api/3/issue/${encodeURIComponent(issueKey)}?notifyUsers=false`,
               { fields: { [fieldId]: value } });
  } catch (e) {
    if (firstTime(`field:${issueKey}:${fieldId}`)) warn(`could not write ${fieldId} on ${issueKey}: ${e.message}`);
  }
}

// ─── RECIPIENTS & NOTIFICATIONS ───────────────────────────────────────────────
async function traineeEmail(issue) {
  const f = issue.fields || {};
  const contact = CF_CONTACT_EMAIL ? readText(f, CF_CONTACT_EMAIL) : "";
  if (EMAIL_RE.test(contact)) return contact;
  if (f.reporter?.emailAddress) return f.reporter.emailAddress;
  try {
    const r = await jira("GET", `/rest/servicedeskapi/request/${encodeURIComponent(issue.key)}`);
    if (r.reporter?.emailAddress) return r.reporter.emailAddress;
  } catch { /* fall through */ }
  return "";
}

// Card → short bilingual public comment (Jira also emails it to the trainee)
const commentFromCard = c =>
  `${c.titleEn} — ${c.introEn}\n${c.titleAr} — ${c.introAr}${c.button?.url ? `\n${c.button.url}` : ""}`;

async function notify(issue, card) {
  if (PUBLIC_COMMENT) await comment(issue.key, commentFromCard(card), true);
  const to = await traineeEmail(issue);
  if (!to && firstTime(`noemail:${issue.key}`)) {
    await comment(issue.key, `⚠️ No trainee email address found (reporter / contact email) — ` +
                             `payment emails for this request go to ${emails.CC_LIST.join(", ") || "nobody"} only.`);
  }
  await emails.sendCard({
    to: to ? [to] : [], subject: `${card.titleEn} — ${issue.key} | ${card.titleAr}`,
    card: { ...card, ref: issue.key }, dryRun: PAY_DRY_RUN, log, warn,
  });
}

// ─── EMAIL CARDS ──────────────────────────────────────────────────────────────
function baseRows(issue, plan) {
  const f = issue.fields || {};
  return [
    ["Trainee Name", "اسم المتدرب", plan?.traineeName || readText(f, CF_TRAINEE_NAME)],
    ["Trainee ID",   "رقم المتدرب", plan?.traineeId   || readText(f, CF_TRAINEE_ID)],
    ["Request No.",  "رقم الطلب",   issue.key],
  ];
}
const nameOf = (issue, plan) => plan?.traineeName || readText(issue.fields, CF_TRAINEE_NAME) || "Trainee";
const paidSoFar = p => {
  const paid = p.installments.filter(i => i.status === "paid");
  return { count: paid.length, amount: sum(paid.map(i => i.amount)) };
};
const discountRow = p => p.discountPct
  ? ["Discount", "الخصم", [`${p.discountPct}% — relative working at the hospital`, `${p.discountPct}% — قريب يعمل في المستشفى`]]
  : null;
const VAT_NOTE = { noteEn: `All amounts include ${VAT_RATE}% VAT.`, noteAr: `جميع المبالغ شاملة ضريبة القيمة المضافة ${VAT_RATE}%.` };

function linkCard(kind, issue, plan, inv) {
  const nums = inv.installments, first = plan.installments.find(i => i.n === nums[0]);
  const lbl = instLabel(nums, plan.months), lblAr = instLabelAr(nums, plan.months);
  const isFirst = nums.includes(1) && !plan.anchor;
  const rows = [
    ...baseRows(issue, plan),
    ["Installment", "القسط", kind === "balance" ? [`Remaining balance (${lbl})`, `المبلغ المتبقي (${lblAr})`] : [lbl, lblAr]],
    ["Amount", "المبلغ", [fmt(inv.amount), fmtAr(inv.amount)]],
    ["Due date", "تاريخ الاستحقاق", isFirst ? ["Before your training starts", "قبل بدء التدريب"] : dateBoth(first.due)],
    discountRow(plan),
    ["Total training fee", "إجمالي رسوم التدريب",
      [`${fmt(plan.total)} (${plan.months} × ${fmt(plan.monthly)})`, `${fmtAr(plan.total)} (${plan.months} × ${fmtAr(plan.monthly)})`]],
  ];
  if (kind === "balance") {
    return { tone: "info", name: nameOf(issue, plan), rows, ...VAT_NOTE,
      titleEn: "Remaining Balance Payment", titleAr: "سداد المبلغ المتبقي",
      introEn: `As requested, here is one link to pay the remaining balance of your training fee (installments ${lbl}): ${fmt(inv.amount)}.`,
      introAr: `بناءً على طلبك، هذا رابط واحد لسداد المبلغ المتبقي من رسوم التدريب (الأقساط ${lblAr}): ${fmtAr(inv.amount)}.`,
      button: { url: inv.url, en: "Pay now", ar: "ادفع الآن" } };
  }
  return { tone: "info", name: nameOf(issue, plan), rows, ...VAT_NOTE,
    titleEn: "Training Fee Payment", titleAr: "سداد رسوم التدريب",
    introEn: isFirst
      ? `Your payment link for installment ${lbl} of your training fee is ready. Please pay ${fmt(inv.amount)} to confirm your training place.`
      : `Your payment link for installment ${lbl} of your training fee is ready. Please pay ${fmt(inv.amount)} by ${dateEn(first.due)}.`,
    introAr: isFirst
      ? `رابط سداد القسط ${lblAr} من رسوم التدريب جاهز. يرجى سداد مبلغ ${fmtAr(inv.amount)} لتأكيد مقعدك في التدريب.`
      : `رابط سداد القسط ${lblAr} من رسوم التدريب جاهز. يرجى سداد مبلغ ${fmtAr(inv.amount)} قبل ${dateAr(first.due)}.`,
    button: { url: inv.url, en: "Pay now", ar: "ادفع الآن" } };
}

function dueCard(kind, issue, plan, inst) {
  const inv  = loadDb().invoices[inst.invoiceId] || { amount: inst.amount, url: inst.url, installments: [inst.n] };
  const lbl  = instLabel(inv.installments, plan.months), lblAr = instLabelAr(inv.installments, plan.months);
  const late = inst.due ? daysBetween(inst.due, today()) : 0;
  const overdueOn = inst.due && addDays(inst.due, GRACE_DAYS + OVERDUE_AFTER);
  const suspendOn = inst.due && addDays(inst.due, SUSPEND_AFTER_DAYS);
  const rows = [
    ...baseRows(issue, plan),
    ["Installment", "القسط", [lbl, lblAr]],
    ["Amount due", "المبلغ المستحق", [fmt(inv.amount), fmtAr(inv.amount)]],
    inst.due && plan.anchor ? ["Due date", "تاريخ الاستحقاق", dateBoth(inst.due)] : null,
  ];
  const button = { url: inv.url, en: "Pay now", ar: "ادفع الآن" };
  const base = { name: nameOf(issue, plan), rows, button };

  if (kind === "reminder-first") return { ...base, tone: "warning",
    titleEn: "Payment Reminder", titleAr: "تذكير بالسداد",
    introEn: `We have not yet received your payment for installment ${lbl} of your training fee (${fmt(inv.amount)}).`,
    introAr: `لم نستلم بعد دفعة القسط ${lblAr} من رسوم التدريب (${fmtAr(inv.amount)}).`,
    noteEn: "Your training place is confirmed as soon as this payment is received.",
    noteAr: "يتم تأكيد مقعدك في التدريب فور استلام هذه الدفعة." };

  if (kind === "reminder") return { ...base, tone: "warning",
    titleEn: "Payment Reminder", titleAr: "تذكير بالسداد",
    introEn: late === 0
      ? `Installment ${lbl} of your training fee (${fmt(inv.amount)}) is due today.`
      : `Installment ${lbl} of your training fee (${fmt(inv.amount)}) was due on ${dateEn(inst.due)} and has not been paid yet.`,
    introAr: late === 0
      ? `القسط ${lblAr} من رسوم التدريب (${fmtAr(inv.amount)}) مستحق اليوم.`
      : `القسط ${lblAr} من رسوم التدريب (${fmtAr(inv.amount)}) كان مستحقاً بتاريخ ${dateAr(inst.due)} ولم يتم سداده بعد.`,
    ...(inst.overdueOn
      ? { noteEn: `Your training will be suspended on ${dateEn(suspendOn)} if the payment is not received.`,
          noteAr: `سيتم إيقاف التدريب بتاريخ ${dateAr(suspendOn)} في حال عدم استلام الدفعة.` }
      : { noteEn: `Please pay before ${dateEn(overdueOn)} to avoid your request being marked as overdue.`,
          noteAr: `يرجى السداد قبل ${dateAr(overdueOn)} لتجنب تحويل طلبك إلى حالة تأخر السداد.` }) };

  if (kind === "overdue") return { ...base, tone: "danger",
    titleEn: "Payment Overdue", titleAr: "تأخر في السداد",
    introEn: `Installment ${lbl} of your training fee (${fmt(inv.amount)}) was due on ${dateEn(inst.due)} and is now overdue. Your request status has been changed to "Payment Overdue".`,
    introAr: `القسط ${lblAr} من رسوم التدريب (${fmtAr(inv.amount)}) كان مستحقاً بتاريخ ${dateAr(inst.due)} وأصبح متأخر السداد. تم تغيير حالة طلبك إلى «تأخر في السداد».`,
    noteEn: `Your training will be suspended on ${dateEn(suspendOn)} if the payment is not received.`,
    noteAr: `سيتم إيقاف التدريب بتاريخ ${dateAr(suspendOn)} في حال عدم استلام الدفعة.` };

  if (kind === "suspended") return { ...base, tone: "danger",
    titleEn: "Training Suspended", titleAr: "إيقاف التدريب",
    introEn: `Your training has been suspended because installment ${lbl} (${fmt(inv.amount)}) is ${SUSPEND_AFTER_DAYS} days overdue. Please pay using the link below and contact the Academy to resume your training.`,
    introAr: `تم إيقاف تدريبك بسبب تأخر سداد القسط ${lblAr} (${fmtAr(inv.amount)}) لمدة ${SUSPEND_AFTER_DAYS} يوماً. يرجى السداد عبر الرابط أدناه والتواصل مع الأكاديمية لاستئناف التدريب.` };

  throw new Error(`unknown card ${kind}`);
}

function receivedCard(issue, plan, inv, payment) {
  const lbl = instLabel(inv.installments, plan.months), lblAr = instLabelAr(inv.installments, plan.months);
  const paid = paidSoFar(plan);
  const next = plan.installments.find(i => i.status !== "paid" && i.status !== "cancelled");
  const done = plan.state === "completed" || !next;
  return { tone: "success", name: nameOf(issue, plan),
    titleEn: "Payment Received", titleAr: "تم استلام الدفعة",
    introEn: `Thank you. We have received your payment of ${fmt(payment.amount)} for installment ${lbl} of your training fee.`,
    introAr: `شكراً لك. تم استلام دفعتك بمبلغ ${fmtAr(payment.amount)} عن القسط ${lblAr} من رسوم التدريب.`,
    rows: [
      ...baseRows(issue, plan),
      ["Amount paid", "المبلغ المدفوع", [fmt(payment.amount), fmtAr(payment.amount)]],
      ["Payment reference", "مرجع الدفع", payment.id],
      ["Paid so far", "المدفوع حتى الآن", [`${paid.count} of ${plan.months} (${fmt(paid.amount)} of ${fmt(plan.total)})`,
                                           `${paid.count} من ${plan.months} (${fmtAr(paid.amount)} من ${fmtAr(plan.total)})`]],
      ["Next installment", "القسط التالي", done ? ["None — fully paid", "لا يوجد — تم السداد بالكامل"]
        : [`${next.n} of ${plan.months} · ${fmt(next.amount)}${next.due ? ` · due ${dateEn(next.due)}` : ""}`,
           `${next.n} من ${plan.months} · ${fmtAr(next.amount)}${next.due ? ` · يستحق ${dateAr(next.due)}` : ""}`]],
    ],
    noteEn: done ? "Your training fee is now fully paid." :
      inv.installments.includes(1) ? "Your training place is confirmed. The link for the next installment will be sent 7 days before it is due." :
      "The link for the next installment will be sent 7 days before it is due.",
    noteAr: done ? "تم سداد رسوم التدريب بالكامل." :
      inv.installments.includes(1) ? "تم تأكيد مقعدك في التدريب. سيتم إرسال رابط القسط التالي قبل تاريخ استحقاقه بـ 7 أيام." :
      "سيتم إرسال رابط القسط التالي قبل تاريخ استحقاقه بـ 7 أيام." };
}

function failedCard(issue, plan, inv, reason) {
  const lbl = instLabel(inv.installments, plan.months), lblAr = instLabelAr(inv.installments, plan.months);
  return { tone: "warning", name: nameOf(issue, plan),
    titleEn: "Payment Unsuccessful", titleAr: "لم تتم عملية الدفع",
    introEn: `Your payment attempt for installment ${lbl} (${fmt(inv.amount)}) was not successful (${reason}). You can try again using the same link.`,
    introAr: `لم تنجح محاولة سداد القسط ${lblAr} (${fmtAr(inv.amount)}). يمكنك المحاولة مرة أخرى باستخدام نفس الرابط.`,
    rows: [...baseRows(issue, plan), ["Amount", "المبلغ", [fmt(inv.amount), fmtAr(inv.amount)]]],
    button: { url: inv.url, en: "Try again", ar: "إعادة المحاولة" } };
}

function docsCard(issue, plan) {
  const openInv = plan?.openInvoiceId ? loadDb().invoices[plan.openInvoiceId] : null;
  return { tone: "info", name: nameOf(issue, plan),
    titleEn: "Documents Required", titleAr: "مستندات مطلوبة",
    introEn: `Your training request ${issue.key} has reached the documents stage. Please submit your ${DOCS_NAME_EN} by uploading it to your request on the ${env("PAY_ACADEMY_NAME", "Alsalama Academy")} portal.`,
    introAr: `وصل طلب التدريب رقم ${issue.key} إلى مرحلة تقديم المستندات. يرجى تقديم ${DOCS_NAME_AR} من خلال رفعه على طلبك في بوابة ${env("PAY_ACADEMY_NAME_AR", "أكاديمية السلامة")}.`,
    rows: [
      ...baseRows(issue, plan),
      ["Required document", "المستند المطلوب", [DOCS_NAME_EN, DOCS_NAME_AR]],
      openInv ? ["Payment link", "رابط السداد", openInv.url] : null,
    ],
    button: portalLink(issue.fields) ? { url: portalLink(issue.fields), en: "Open my request", ar: "فتح طلبي" } : null };
}

// ─── PLAN ─────────────────────────────────────────────────────────────────────
function split(total, parts) {                      // last part absorbs the rounding
  const per = Math.floor(total / parts);
  return Array.from({ length: parts }, (_, i) => (i === parts - 1 ? total - per * (parts - 1) : per));
}

function buildPlan(issue) {
  const f = issue.fields;
  const total  = toMinorUnits(f[CF_TOTAL_COST]);
  const months = Number(f[CF_DURATION]);
  const discountPct = readText(f, CF_RELATIVE).toLowerCase() === RELATIVE_YES.toLowerCase() ? DISCOUNT_PCT : 0;

  if (!total) return { error: `Total Training Cost (${CF_TOTAL_COST}) is empty` };
  if (!Number.isInteger(months) || months < 1) {
    return { error: `Training Duration In Months (${CF_DURATION}) must be a whole number of months (it is ${f[CF_DURATION] ?? "empty"})` };
  }
  const net     = Math.round(total * (100 - discountPct) / 100);
  const amounts = split(net, months);
  const base    = split(total, months);
  if (amounts.some(a => a < 100)) {
    return { error: `each monthly installment would be ${fmt(amounts[0])} — Moyasar's minimum is 1.00 ${PAY_CURRENCY} ` +
                    `(Total Training Cost ${fmt(total)} over ${months} month(s))` };
  }
  return {
    key: issue.key, state: "active",
    traineeName: readText(f, CF_TRAINEE_NAME), traineeId: readText(f, CF_TRAINEE_ID),
    fingerprint: `${total}|${months}|${discountPct}`,
    months, totalBase: total, discountPct, total: net, monthly: amounts[0], monthlyBase: base[0],
    anchor: null, openInvoiceId: null, createdAt: nowIso(), updatedAt: nowIso(),
    installments: amounts.map((a, i) => ({ n: i + 1, amount: a, base: base[i], due: i === 0 ? today() : null, status: "pending" })),
  };
}

function currentInstallment(plan) {
  return plan.installments.find(i => i.status === "open" || i.status === "pending") || null;
}

function statusLabel(plan) {
  if (plan.state === "stopped") return LABEL.stopped;
  const cur = currentInstallment(plan);
  if (!cur) return LABEL.fullyPaid;
  if (cur.suspendedOn) return LABEL.suspended;
  if (cur.overdueOn)   return LABEL.overdue;
  if (cur.status === "open") return LABEL.due;
  return LABEL.upToDate;
}

// "Installments Paid":  1 of 3 paid · next: installment 2 · 1,725.00 SAR · due 01 Jan 2027
function progressText(plan) {
  const paid = paidSoFar(plan);
  const head = `${paid.count} of ${plan.months} paid`;
  if (plan.state === "stopped") return `${head} · billing stopped`;
  const cur = currentInstallment(plan);
  if (!cur) return `${head} · fully paid`;
  const due  = !plan.anchor ? "due before training starts" : `due ${dateEn(cur.due)}`;
  const late = cur.suspendedOn ? " · training suspended" : cur.overdueOn ? " · OVERDUE" : "";
  return `${head} · next: installment ${cur.n} · ${fmt(cur.amount)} · ${due}${late}`.slice(0, 255);
}
// "Amount Paid":  1,725.00 SAR of 5,175.00 SAR
const amountPaidText = plan => `${fmt(paidSoFar(plan).amount)} of ${fmt(plan.total)}`;
// "Total after discount" (only when the relative discount applies)
const discountedText = plan => plan.discountPct
  ? `${fmt(plan.total)} after ${plan.discountPct}% discount (was ${fmt(plan.totalBase)}) · ${plan.months} × ${fmt(plan.monthly)}`.slice(0, 255)
  : null;

// Writes the ticket's payment fields — each one only when its value changed.
async function refreshJira(key, issue) {
  const plan = getPlan(key);
  if (!plan) return;
  if (!issue) { try { issue = await getIssue(key); } catch { return; } }
  const f = issue.fields || {};

  const current = Array.isArray(f[CF_STATUS_LABELS]) ? f[CF_STATUS_LABELS] : [];
  const wanted  = current.filter(l => !MANAGED_LABELS.has(l));
  if (plan.discountPct) wanted.push(LABEL.discount);
  wanted.push(statusLabel(plan));
  const same = wanted.length === current.length && wanted.every(l => current.includes(l));
  if (!same) await updateField(key, CF_STATUS_LABELS, wanted);

  const texts = [[CF_PROGRESS, progressText(plan)], [CF_AMOUNT_PAID, amountPaidText(plan)], [CF_DISCOUNTED, discountedText(plan)]];
  for (const [field, value] of texts) {
    if (field && (value || null) !== (f[field] || null)) await updateField(key, field, value);
  }
}

// ─── INVOICES ─────────────────────────────────────────────────────────────────
async function issueInvoice(key, nums, kind) {
  const plan  = getPlan(key);
  const insts = plan.installments.filter(i => nums.includes(i.n));
  const amount  = sum(insts.map(i => i.amount));
  const baseAmt = sum(insts.map(i => i.base));
  const vat     = Math.round(amount * VAT_RATE / (100 + VAT_RATE));
  const label   = instLabel(nums, plan.months);
  const who     = `${plan.traineeName || "Trainee"}${plan.traineeId ? ` (${plan.traineeId})` : ""}`;

  const body = {
    amount, currency: PAY_CURRENCY,
    description: `${PAY_DESC_PREFIX} — ${key} — ${kind === "balance" ? "remaining balance" : "installment"} ${label} — ${who}`.slice(0, 255),
    // Read back by the ERP for the ZATCA invoice — values are strings on purpose.
    metadata: {
      issue_key: key, trainee_id: plan.traineeId, trainee_name: plan.traineeName,
      installment: label, installment_numbers: nums.join(","), installments_total: String(plan.months), kind,
      amount_before_discount: (baseAmt / 100).toFixed(2), discount_pct: String(plan.discountPct),
      vat_rate: String(VAT_RATE), vat_included: "true",
      net_amount: ((amount - vat) / 100).toFixed(2), vat_amount: (vat / 100).toFixed(2),
    },
    ...(PAY_SUCCESS_URL ? { success_url: PAY_SUCCESS_URL } : {}),
    ...(PAY_BACK_URL    ? { back_url:    PAY_BACK_URL }    : {}),
    ...(PAY_INVOICE_DAYS > 0 ? { expired_at: new Date(clock() + PAY_INVOICE_DAYS * DAY).toISOString() } : {}),
  };

  if (PAY_DRY_RUN) { log(`[dry-run] would create invoice for ${key} (${label}): ${fmt(amount)}`); return null; }

  const inv = await moyasar("POST", "/invoices", body);
  mutatePlan(key, (p, db) => {
    db.invoices[inv.id] = {
      issueKey: key, amount, currency: PAY_CURRENCY, url: inv.url, status: inv.status || "initiated",
      installments: nums, kind, live: !TEST_MODE, createdAt: nowIso(), updatedAt: nowIso(),
    };
    for (const i of p.installments) {
      if (nums.includes(i.n)) Object.assign(i, { status: "open", invoiceId: inv.id, url: inv.url, issuedOn: today() });
    }
    p.openInvoiceId = inv.id;
  });
  log(`🧾 ${key}: ${kind} ${label} → invoice ${inv.id} ${fmt(amount)} → ${inv.url}`);
  await updateField(key, CF_INVOICE_URL, inv.url);
  return { id: inv.id, url: inv.url, amount, installments: nums, kind };
}

// Cancels a link that is being replaced. If it turns out to be paid already,
// returns that payment so the caller applies it instead.
async function cancelInvoice(id) {
  if (PAY_DRY_RUN) return {};
  try {
    const inv = await moyasar("GET", `/invoices/${id}`);
    const paid = (inv.payments || []).find(isPaidPayment);
    if (paid) return { paid: { ...paid, invoice_id: id } };
    if (!["canceled", "cancelled", "expired", "voided"].includes(inv.status)) {
      await moyasar("PUT", `/invoices/${id}/cancel`);
    }
    setInvoice(id, { status: "cancelled" });
  } catch (e) {
    // Kept as "superseded" and still checked every poll, so a late payment is never missed.
    warn(`cancel ${id}: ${e.message} — kept as superseded and still watched`);
    setInvoice(id, { status: "superseded" });
  }
  return {};
}

// Releases the open link (installments go back to "pending" so they can be re-issued).
async function releaseOpenLink(key) {
  const plan = getPlan(key);
  if (!plan?.openInvoiceId) return {};
  const r = await cancelInvoice(plan.openInvoiceId);
  if (r.paid) return r;
  mutatePlan(key, p => {
    for (const i of p.installments) {
      if (i.status === "open" && i.invoiceId === p.openInvoiceId) Object.assign(i, { status: "pending", invoiceId: null, url: null });
    }
    p.openInvoiceId = null;
  });
  return {};
}

// ─── STEP 1: TICKET IN "WAITING FOR PAYMENT" → PLAN + INSTALLMENT 1 ───────────
async function stillWaiting(key) {
  return isStatus(await getIssue(key), STATUS_WAITING);
}

async function handleWaiting(issue) {
  const key = issue.key;
  const db  = loadDb();
  let plan  = db.plans[key];

  // Paid in one go before installments existed → never charge again.
  const legacyPaid = !plan && Object.entries(db.invoices).find(([, r]) => r.issueKey === key && !r.installments && r.status === "paid");
  const firstPaid  = plan && plan.installments[0]?.status === "paid";
  if (legacyPaid || firstPaid) {
    if (firstTime(`paid:${key}`) && await stillWaiting(key)) {
      await comment(key, `This request has already paid ${legacyPaid ? `in full (invoice ${legacyPaid[0]})` : "installment 1"}, ` +
                         `so no new payment link was created. Move it to "${STATUS_PAID}" manually if that is correct.`);
    }
    return;
  }

  const built = buildPlan(issue);
  if (built.error) {
    if (firstTime(`invalid:${key}:${built.error}`)) {
      warn(`${key}: ${built.error} — no payment link created.`);
      await comment(key, `Payment link not created: ${built.error}. Fix the field — the link is created automatically within a few minutes.`);
    }
    return;
  }

  // Same plan already has its installment-1 link → nothing to do.
  if (plan && plan.fingerprint === built.fingerprint && plan.installments[0].status === "open") return;
  if (!(await stillWaiting(key))) return;

  if (PAY_DRY_RUN) {
    if (firstTime(`preview:${key}:${built.fingerprint}`)) log(previewText(built));
    return;
  }

  // Open full-amount link from the version before installments → cancel it first,
  // so the trainee can never pay both.
  for (const [oldId] of Object.entries(loadDb().invoices)
         .filter(([, r]) => r.issueKey === key && !r.installments && r.status === "initiated")) {
    const r = await cancelInvoice(oldId);
    if (r.paid) return applyPaymentUnlocked(r.paid, "legacy-cancel-check");
    log(`${key}: old single-payment link ${oldId} cancelled — moving to installments`);
  }

  // Cost / duration / discount changed before installment 1 was paid → rebuild.
  if (plan?.openInvoiceId) {
    const r = await cancelInvoice(plan.openInvoiceId);
    if (r.paid) return applyPaymentUnlocked(r.paid, "cancel-check");
    log(`${key}: plan inputs changed (${plan.fingerprint} → ${built.fingerprint}) — rebuilding the schedule`);
  }
  mutate(db2 => { db2.plans[key] = built; });

  const inv = await issueInvoice(key, [1], "installment");
  plan = getPlan(key);
  await refreshJira(key, issue);
  await notify(issue, linkCard("installment", issue, plan, inv));
}

function previewText(p) {
  const anchor = anchorFor(clock());
  const later  = p.installments.slice(1).map(i => {
    const due = addMonths(anchor, i.n - 1);
    return `#${i.n} ${fmt(i.amount)} due ${dateEn(due)} (link ${dateEn(addDays(due, -SEND_DAYS_BEFORE))})`;
  });
  return `[dry-run] ${p.key}: ${p.months} × ${fmt(p.monthly)}` +
         `${p.discountPct ? ` (${p.discountPct}% discount, before ${fmt(p.monthlyBase)})` : ""} = ${fmt(p.total)}. ` +
         `#1 link now. If paid today: ${later.join(", ") || "no further installments"}.`;
}

// ─── STEP 2: APPLY A PAYMENT RESULT ───────────────────────────────────────────
//  `payment` must come from the Moyasar API (never from the webhook body).
async function applyPayment(payment, source) {
  const rec = payment.invoice_id && loadDb().invoices[payment.invoice_id];
  if (!rec) {
    warn(`${source}: payment ${payment.id} (invoice ${payment.invoice_id || "none"}) is not one of ours — ignored.`);
    return { ignored: "unknown-invoice" };
  }
  return withLock(rec.issueKey, () => applyPaymentUnlocked(payment, source));
}

async function applyPaymentUnlocked(payment, source) {
  const id  = payment.invoice_id;
  const rec = loadDb().invoices[id];
  if (!rec) return { ignored: "unknown-invoice" };
  const key = rec.issueKey;
  if (!rec.installments) return applyLegacyPayment(rec, id, payment);

  if (isPaidPayment(payment)) {
    if (rec.status === "paid") return { ignored: "already-paid", issueKey: key };
    if (payment.amount !== rec.amount || String(payment.currency).toUpperCase() !== rec.currency) {
      warn(`${key}: AMOUNT MISMATCH on payment ${payment.id}: got ${fmt(payment.amount, payment.currency)}, expected ${fmt(rec.amount, rec.currency)}`);
      if (firstTime(`mismatch:${payment.id}`)) {
        await comment(key, `⚠️ Payment ${payment.id} received ${fmt(payment.amount, payment.currency)} but the invoice was ` +
                           `${fmt(rec.amount, rec.currency)}. Not marked as paid — please review in Moyasar.`);
      }
      return { error: "amount-mismatch", issueKey: key };
    }

    const before    = getPlan(key);
    if (!before) { warn(`${key}: invoice ${id} has no plan — ignored`); return { ignored: "no-plan", issueKey: key }; }
    const duplicate = rec.installments.every(n => before.installments.find(i => i.n === n)?.status === "paid");
    const plan = mutatePlan(key, (p, db) => {
      Object.assign(db.invoices[id], { status: "paid", resolvedPaymentId: payment.id, paidAt: nowIso(), updatedAt: nowIso() });
      if (duplicate) return;
      for (const i of p.installments) {
        if (rec.installments.includes(i.n) && i.status !== "paid") {
          Object.assign(i, { status: "paid", paidAt: nowIso(), paymentId: payment.id, invoiceId: id });
        }
      }
      if (!p.anchor && rec.installments.includes(1)) {
        p.anchor = anchorFor(clock());
        for (const i of p.installments) if (i.n > 1) i.due = addMonths(p.anchor, i.n - 1);
      }
      if (p.openInvoiceId === id) p.openInvoiceId = null;
      if (p.state === "active" && !currentInstallment(p)) p.state = "completed";
    });

    if (duplicate) {
      await comment(key, `⚠️ Payment ${payment.id} (${fmt(payment.amount)}) was received for installment(s) ` +
                         `${rec.installments.join(", ")} that were already paid. This is a DUPLICATE payment — please arrange a refund.`);
      return { error: "duplicate", issueKey: key };
    }

    // Another open link now covers something already paid (old link paid after a balance link) → release it.
    if (plan.openInvoiceId) {
      const other = loadDb().invoices[plan.openInvoiceId];
      if (other?.installments?.some(n => rec.installments.includes(n))) {
        const r = await releaseOpenLink(key);
        if (r.paid) await applyPaymentUnlocked(r.paid, "release-check");
      }
    }

    const issue  = await getIssue(key);
    const status = statusOf(issue);
    if (rec.installments.includes(1) && [STATUS_WAITING, STATUS_FAILED].some(s => isStatus(issue, s))) {
      await tryTransition(key, STATUS_PAID, `Installment 1 was paid (${payment.id})`);
    } else if (isStatus(issue, STATUS_OVERDUE)) {
      const stillLate = getPlan(key).installments.some(i => i.status === "open" && i.overdueOn);
      if (!stillLate) await tryTransition(key, STATUS_TRAINING, `The overdue installment was paid (${payment.id})`);
    } else if (isStatus(issue, STATUS_SUSPENDED)) {
      await comment(key, `💰 Installment(s) ${rec.installments.join(", ")} paid while the training is suspended ` +
                         `(payment ${payment.id}). Please move the request back to "${STATUS_TRAINING}" manually.`);
    }

    log(`💰 ${key}: ${instLabel(rec.installments, plan.months)} paid (${fmt(payment.amount)}, ${payment.id}) via ${source}`);
    await comment(key, `Payment received: ${fmt(payment.amount)} for installment ${instLabel(rec.installments, plan.months)} — ` +
                       `Moyasar payment ${payment.id}${TEST_MODE ? " (TEST MODE)" : ""}. Was in "${status}".`);
    await refreshJira(key);
    await notify(issue, receivedCard(issue, getPlan(key), rec, payment));
    return { ok: true, issueKey: key, installments: rec.installments };
  }

  if (payment.status === "failed") {
    if (rec.lastFailedPaymentId === payment.id) return { ignored: "already-handled", issueKey: key };
    setInvoice(id, { lastFailedPaymentId: payment.id });
    const reason = payment.source?.message || payment.source?.response_code || "declined";
    const issue  = await getIssue(key);
    const plan   = getPlan(key);

    if (rec.installments.includes(1) && ON_FAILED === "transition" && isStatus(issue, STATUS_WAITING)) {
      await tryTransition(key, STATUS_FAILED, `Installment 1 payment failed (${reason})`);
    }
    await comment(key, `Payment attempt failed for installment ${instLabel(rec.installments, plan.months)} (${reason}) — ` +
                       `Moyasar payment ${payment.id}. The trainee was sent the same link to retry.`);
    await notify(issue, failedCard(issue, plan, rec, reason));
    return { ok: true, issueKey: key, note: "failure recorded" };
  }

  return { ignored: `payment-status-${payment.status}`, issueKey: key };
}

// Invoices created before installments existed (single full payment).
async function applyLegacyPayment(rec, id, payment) {
  const key = rec.issueKey;
  if (!isPaidPayment(payment) || rec.status === "paid") return { ignored: "legacy", issueKey: key };
  if (payment.amount !== rec.amount) return { error: "amount-mismatch", issueKey: key };
  setInvoice(id, { status: "paid", resolvedPaymentId: payment.id, paidAt: nowIso() });
  const issue = await getIssue(key);
  if ([STATUS_WAITING, STATUS_FAILED].some(s => isStatus(issue, s))) {
    await tryTransition(key, STATUS_PAID, `Payment ${payment.id} was received`);
  }
  await comment(key, `Payment received: ${fmt(payment.amount)} — Moyasar payment ${payment.id}${TEST_MODE ? " (TEST MODE)" : ""}.`);
  return { ok: true, issueKey: key };
}

// ─── RECONCILE OPEN INVOICES (works without the webhook) ──────────────────────
async function reconcileOpenInvoices() {
  const watched = Object.entries(loadDb().invoices).filter(([, r]) => r.status === "initiated" || r.status === "superseded");
  for (const [invoiceId, rec] of watched) {
    try {
      const inv = await moyasar("GET", `/invoices/${invoiceId}`);
      const payments = Array.isArray(inv.payments) ? inv.payments : [];
      const paid = payments.find(isPaidPayment);
      if (paid) { await applyPayment({ ...paid, invoice_id: invoiceId }, "reconcile"); continue; }

      const lastFailed = payments.filter(p => p.status === "failed").pop();
      if (lastFailed && rec.status === "initiated") await applyPayment({ ...lastFailed, invoice_id: invoiceId }, "reconcile");

      if (["expired", "canceled", "cancelled", "voided", "failed"].includes(inv.status)) {
        setInvoice(invoiceId, { status: inv.status });
        // A link that expired unpaid goes back to "pending" and is re-issued by the daily run.
        if (rec.installments) {
          await withLock(rec.issueKey, async () => {
            const p = getPlan(rec.issueKey);
            if (p?.openInvoiceId === invoiceId) {
              mutatePlan(rec.issueKey, pp => {
                for (const i of pp.installments) if (i.invoiceId === invoiceId && i.status === "open") Object.assign(i, { status: "pending", invoiceId: null, url: null });
                pp.openInvoiceId = null;
              });
              log(`${rec.issueKey}: link ${invoiceId} is ${inv.status} — a new one goes out with the next daily run.`);
            }
          });
        }
      }
    } catch (e) {
      warn(`reconcile ${invoiceId} (${rec.issueKey}): ${e.message}`);
    }
  }
}

// ─── STEP 3: DAILY RUN (09:00 Riyadh) — links, reminders, overdue, suspension ─
let lastDailyRunMem = null;
async function dailyRun({ record = true } = {}) {
  const keys = Object.values(loadDb().plans).filter(p => p.state === "active").map(p => p.key);
  log(`📅 daily run ${today()} — ${keys.length} active plan(s)`);
  for (const key of keys) {
    try { await withLock(key, () => dailyForPlan(key)); }
    catch (e) { console.error(`[Pay] ❌ daily ${key}: ${e.message}`); }
  }
  if (!record) return keys;
  lastDailyRunMem = today();
  if (!PAY_DRY_RUN) mutate(db => { db.meta.lastDailyRun = today(); });
  return keys;
}

async function dailyForPlan(key) {
  let plan = getPlan(key);
  if (!plan || plan.state !== "active") return;

  let issue;
  try { issue = await getIssue(key); }
  catch (e) {
    if (e.status === 404) return stopBilling(key, null, "the ticket no longer exists");
    throw e;
  }
  const status = statusOf(issue);
  if (issue.fields.status?.statusCategory?.key === "done" && !STOP_EXCLUDE.includes(status.toLowerCase())) {
    return stopBilling(key, issue, `the request reached "${status}"`);
  }

  // Installment 1 not paid yet: reminders while the ticket waits for it.
  if (!plan.anchor) return remindFirstInstallment(key, issue);

  plan = await applyDurationChange(key, issue);
  if (plan.state !== "active") return refreshJira(key, issue);

  const cur = currentInstallment(plan);
  if (!cur) {
    mutatePlan(key, p => { p.state = "completed"; });
    return refreshJira(key, issue);
  }
  const t = today();

  if (cur.status === "pending") {
    if (daysBetween(t, cur.due) > SEND_DAYS_BEFORE) return refreshJira(key, issue);   // too early
    const inv = await issueInvoice(key, [cur.n], "installment");
    if (!inv) return;
    await refreshJira(key, issue);
    return notify(issue, linkCard("installment", issue, getPlan(key), inv));
  }

  // cur is open (its link is out)
  const late = daysBetween(cur.due, t);
  const markInst = patch => mutatePlan(key, p => Object.assign(p.installments.find(i => i.n === cur.n), patch));

  if (late >= SUSPEND_AFTER_DAYS && !cur.suspendedOn) {
    markInst({ suspendedOn: t, lastReminder: t });
    if (isStatus(issue, STATUS_OVERDUE) || isStatus(issue, STATUS_TRAINING)) {
      await tryTransition(key, STATUS_SUSPENDED, `Installment ${cur.n} is ${late} days overdue`);
    }
    await comment(key, `⛔ Installment ${cur.n} of ${plan.months} (${fmt(cur.amount)}) is ${late} days overdue — training suspended. ` +
                       `If it is paid, move the request back to "${STATUS_TRAINING}" manually.`);
    await refreshJira(key, issue);
    return notify(issue, dueCard("suspended", issue, getPlan(key), getPlan(key).installments.find(i => i.n === cur.n)));
  }
  if (cur.suspendedOn) return refreshJira(key, issue);                  // handled by the Academy from here

  if (late >= GRACE_DAYS + OVERDUE_AFTER && !cur.overdueOn) {
    markInst({ overdueOn: t, lastReminder: t });
    if (isStatus(issue, STATUS_TRAINING)) {
      await tryTransition(key, STATUS_OVERDUE, `Installment ${cur.n} is ${late} days overdue`);
    } else {
      await comment(key, `⚠️ Installment ${cur.n} of ${plan.months} is ${late} days overdue, but the request is in "${status}" ` +
                         `(not "${STATUS_TRAINING}"), so its status was not changed.`);
    }
    await refreshJira(key, issue);
    return notify(issue, dueCard("overdue", issue, getPlan(key), getPlan(key).installments.find(i => i.n === cur.n)));
  }

  if (late >= 0 && (!cur.lastReminder || daysBetween(cur.lastReminder, t) >= REMIND_EVERY_DAYS)) {
    markInst({ lastReminder: t, reminders: (cur.reminders || 0) + 1 });
    await refreshJira(key, issue);
    return notify(issue, dueCard("reminder", issue, getPlan(key), getPlan(key).installments.find(i => i.n === cur.n)));
  }
  return refreshJira(key, issue);
}

async function remindFirstInstallment(key, issue) {
  const first = getPlan(key).installments[0];
  if (first.status !== "open" || ![STATUS_WAITING, STATUS_FAILED].some(s => isStatus(issue, s))) return;
  const t = today();
  const age = daysBetween(first.issuedOn, t);
  if (age > GRACE_DAYS) {
    if (!first.staleNoted) {
      mutatePlan(key, p => { p.installments[0].staleNoted = t; });
      await comment(key, `⚠️ Installment 1 has not been paid ${age} days after the link was sent. Reminders have stopped — please follow up.`);
    }
    return;
  }
  const lastSent = first.lastReminder || first.issuedOn;
  if (age >= REMIND_EVERY_DAYS && daysBetween(lastSent, t) >= REMIND_EVERY_DAYS) {
    mutatePlan(key, p => Object.assign(p.installments[0], { lastReminder: t, reminders: (first.reminders || 0) + 1 }));
    await notify(issue, dueCard("reminder-first", issue, getPlan(key), getPlan(key).installments[0]));
  }
}

async function stopBilling(key, issue, why) {
  const r = await releaseOpenLink(key);
  if (r.paid) await applyPaymentUnlocked(r.paid, "stop-check");
  const plan = mutatePlan(key, p => {
    for (const i of p.installments) if (i.status === "pending" || i.status === "open") i.status = "cancelled";
    p.state = p.installments.every(i => i.status === "paid") ? "completed" : "stopped";
    p.stoppedReason = why;
  });
  const cancelled = plan.installments.filter(i => i.status === "cancelled");
  log(`⏹️  ${key}: billing stopped — ${why}`);
  if (cancelled.length) {
    await comment(key, `Billing stopped because ${why}. ${cancelled.length} unpaid installment(s) cancelled ` +
                       `(${fmt(sum(cancelled.map(i => i.amount)))}). Refunds, if any, are handled by Finance.`);
  }
  if (issue) await refreshJira(key, issue);
}

// Duration changed after the schedule started → extend at the locked monthly
// price, or drop unpaid months beyond the new duration.
async function applyDurationChange(key, issue) {
  const plan   = getPlan(key);
  const months = Number(issue.fields[CF_DURATION]);
  if (!Number.isInteger(months) || months < 1 || months === plan.months) return plan;

  if (months > plan.months) {
    const added = months - plan.months;
    const p2 = mutatePlan(key, p => {
      for (let n = p.months + 1; n <= months; n++) {
        p.installments.push({ n, amount: p.monthly, base: p.monthlyBase, due: addMonths(p.anchor, n - 1), status: "pending" });
      }
      p.months = months;
      p.total  = sum(p.installments.filter(i => i.status !== "cancelled").map(i => i.amount));
    });
    await comment(key, `Training duration extended to ${months} months: ${added} installment(s) of ${fmt(plan.monthly)} added ` +
                       `at the locked price (new total ${fmt(p2.total)}).`);
    return p2;
  }

  // Shortened
  const beyond = plan.installments.filter(i => i.n > months);
  if (beyond.some(i => i.status === "open")) {
    const r = await releaseOpenLink(key);
    if (r.paid) { await applyPaymentUnlocked(r.paid, "duration-check"); return getPlan(key); }
  }
  const paidBeyond = beyond.filter(i => i.status === "paid");
  const p2 = mutatePlan(key, p => {
    p.installments = p.installments.filter(i => i.n <= months || i.status === "paid");
    p.months = Math.max(months, ...p.installments.map(i => i.n));
    p.total  = sum(p.installments.filter(i => i.status !== "cancelled").map(i => i.amount));
    if (!currentInstallment(p)) p.state = "completed";
  });
  await comment(key, `Training duration reduced to ${months} months: unpaid installments beyond month ${months} removed ` +
                     `(new total ${fmt(p2.total)}).` +
                     (paidBeyond.length ? ` ⚠️ ${paidBeyond.length} installment(s) beyond the new duration were already paid — refund via Finance.` : ""));
  return p2;
}

// ─── "pay_remaining" — staff ask for one link for the whole remaining balance ─
async function handleBalanceRequest(issue) {
  const key  = issue.key;
  const plan = getPlan(key);
  if (!plan || plan.state !== "active") {
    if (firstTime(`balance:${key}`)) await comment(key, `"${LABEL.payRemaining}" was added, but this request has no active installment plan.`);
    return;
  }
  const unpaid = plan.installments.filter(i => i.status === "open" || i.status === "pending").map(i => i.n);
  const open   = plan.openInvoiceId && loadDb().invoices[plan.openInvoiceId];
  const covered = open && unpaid.length === open.installments.length && unpaid.every(n => open.installments.includes(n));

  if (PAY_DRY_RUN) { if (firstTime(`balance:${key}`)) log(`[dry-run] ${key}: would issue one link for installments ${unpaid.join(", ")}`); return; }

  if (unpaid.length && !covered) {
    const r = await releaseOpenLink(key);
    if (r.paid) { await applyPaymentUnlocked(r.paid, "balance-check"); return refreshJira(key); }
    const inv = await issueInvoice(key, unpaid, unpaid.length > 1 ? "balance" : "installment");
    if (inv) await notify(issue, linkCard(inv.kind, issue, getPlan(key), inv));
  }
  await refreshJira(key);                                 // also removes the "pay_remaining" label
}

// ─── DOCUMENTS SUBMISSION EMAIL ───────────────────────────────────────────────
async function pollDocsStatus() {
  if (!DOCS_STATUS) return;
  const issues = await searchIssues(`status = "${DOCS_STATUS}"`);
  for (const issue of issues) {
    // One email per entry into the status (re-entering sends it again)
    const marker = issue.fields[CF_REQUEST_TYPE]?.currentStatus?.statusDate?.iso8601
                || issue.fields.statuscategorychangedate || "entered";
    if (loadDb().notices[issue.key]?.docs === marker) continue;
    if (PAY_DRY_RUN) { if (firstTime(`docs:${issue.key}:${marker}`)) log(`[dry-run] ${issue.key}: would request the ${DOCS_NAME_EN}`); continue; }
    await withLock(issue.key, async () => {
      await notify(issue, docsCard(issue, getPlan(issue.key)));
      mutate(db => { db.notices[issue.key] = { ...(db.notices[issue.key] || {}), docs: marker, docsSentAt: nowIso() }; });
      log(`📄 ${issue.key}: ${DOCS_NAME_EN} requested`);
    });
  }
}

// ─── CERTIFICATE HOLD (called from certificate-server.js) ─────────────────────
function billingStatus(key) {
  const plan = getPlan(key);
  if (!plan) return { hasPlan: false, fullyPaid: true };
  // Installments cancelled because billing stopped are no longer owed.
  const unpaid    = plan.installments.filter(i => i.status === "open" || i.status === "pending");
  const cancelled = plan.installments.filter(i => i.status === "cancelled");
  return { hasPlan: true, fullyPaid: unpaid.length === 0, outstanding: fmt(sum(unpaid.map(i => i.amount))),
           cancelled: cancelled.length, state: plan.state };
}
async function holdCertificateIfUnpaid(key) {
  const b = billingStatus(key);
  if (b.fullyPaid) return false;
  const marker = loadDb().notices[key]?.certHeld;
  if (!marker && !PAY_DRY_RUN) {
    mutate(db => { db.notices[key] = { ...(db.notices[key] || {}), certHeld: nowIso() }; });
    await comment(key, `🎓 Certificate on hold: ${b.outstanding} in installments is still unpaid. ` +
                       `It is issued automatically once everything is paid.`);
  }
  return true;
}

// ─── POLL LOOP ────────────────────────────────────────────────────────────────
let polling = false;
async function pollPayments() {
  if (polling) return;
  polling = true;
  try {
    await reconcileOpenInvoices();              // results first, so a paid ticket never gets a 2nd link

    const waiting = await searchIssues(`status = "${STATUS_WAITING}"`);
    for (const issue of waiting) {
      try { await withLock(issue.key, () => handleWaiting(issue)); }
      catch (e) { console.error(`[Pay] ❌ ${issue.key}: ${e.message}`); }
    }

    const cfNum = CF_STATUS_LABELS.replace("customfield_", "");
    try {
      for (const issue of await searchIssues(`cf[${cfNum}] = "${LABEL.payRemaining}"`)) {
        try { await withLock(issue.key, () => handleBalanceRequest(issue)); }
        catch (e) { console.error(`[Pay] ❌ balance ${issue.key}: ${e.message}`); }
      }
    } catch (e) { if (firstTime("balance-search")) warn(`pay_remaining search failed: ${e.message}`); }

    try { await pollDocsStatus(); }
    catch (e) { console.error(`[Pay] ❌ documents: ${e.message}`); }

    const lastRun = PAY_DRY_RUN ? lastDailyRunMem : loadDb().meta.lastDailyRun;
    if (localHour() >= DAILY_HOUR && lastRun !== today()) await dailyRun();
  } catch (e) {
    console.error(`[Pay] ❌ poll error: ${e.message}`);
  } finally {
    polling = false;
  }
}

// ─── ROUTES ───────────────────────────────────────────────────────────────────
function requireKey(req, res, next) {
  if (PAY_API_KEY && safeEqual(req.get("x-api-key"), PAY_API_KEY)) return next();
  // A browser cannot set a header, so read-only pages also accept ?key= (as the certificate service does)
  if (PAY_API_KEY && req.method === "GET" && safeEqual(req.query.key, PAY_API_KEY)) return next();
  if (!PAY_API_KEY && ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress)) return next();
  res.status(401).json({ error: "Invalid or missing x-api-key (or ?key= on GET pages)" });
}

function mount(app) {
  // Moyasar → us. 200 for events we deliberately skip (no retry), 5xx on
  // transient errors so Moyasar retries.
  app.post("/payments/moyasar/webhook", async (req, res) => {
    const evt = req.body || {};
    if (!MOYASAR_WH_SECRET || !safeEqual(evt.secret_token, MOYASAR_WH_SECRET)) {
      warn(`webhook rejected: bad secret_token from ${req.ip}`);
      return res.status(401).json({ error: "unauthorized" });
    }
    if (!["payment_paid", "payment_failed"].includes(evt.type)) return res.json({ ignored: evt.type });
    if (!evt.id || !evt.data?.id) return res.status(400).json({ error: "missing id" });
    if (!!evt.live === TEST_MODE) return res.json({ ignored: "live/test mode mismatch" });
    if (loadDb().events[evt.id]) return res.json({ ignored: "duplicate" });

    try {
      const payment = await moyasar("GET", `/payments/${encodeURIComponent(evt.data.id)}`);
      const result  = await applyPayment(payment, `webhook ${evt.type}`);
      mutate(db => { db.events[evt.id] = nowIso(); });
      res.json(result);
    } catch (e) {
      console.error(`[Pay] ❌ webhook ${evt.id}: ${e.message}`);
      res.status(502).json({ error: "processing failed, retry" });
    }
  });

  app.get("/payments/health", (req, res) => {
    const db = loadDb();
    const plans = Object.values(db.plans);
    const count = s => plans.filter(p => p.state === s).length;
    res.json({
      enabled: PAY_ENABLED, dryRun: PAY_DRY_RUN, mode: MOYASAR_SECRET_KEY ? (TEST_MODE ? "test" : "live") : "no-key",
      webhook: !!MOYASAR_WH_SECRET, project: PAY_PROJECT_KEY, pollMinutes: POLL_INTERVAL / 60000,
      dailyRunAt: `${String(DAILY_HOUR).padStart(2, "0")}:00 (UTC+${TZ_OFFSET_MIN / 60})`, lastDailyRun: db.meta.lastDailyRun || null,
      plans: { active: count("active"), completed: count("completed"), stopped: count("stopped") },
      openLinks: Object.values(db.invoices).filter(r => r.status === "initiated").length,
    });
  });
  app.get("/payments/issue/:key", requireKey, (req, res) => {
    const key = req.params.key.toUpperCase();
    const db  = loadDb();
    res.json({
      plan: db.plans[key] || null,
      invoices: Object.entries(db.invoices).filter(([, r]) => r.issueKey === key).map(([id, r]) => ({ id, ...r })),
    });
  });
  app.post("/payments/poll-now", requireKey, (req, res) => {
    pollPayments();
    res.json({ ok: true, message: "poll triggered" });
  });
  // Runs the 09:00 job now (reminders / next links / overdue) — for testing
  app.post("/payments/daily-now", requireKey, (req, res) => {
    dailyRun().catch(e => console.error(`[Pay] ❌ daily: ${e.message}`));
    res.json({ ok: true, message: "daily run triggered" });
  });
  // TEST MODE ONLY: run the 09:00 job as if today were ?date=YYYY-MM-DD, to walk
  // a schedule (next link, reminders, overdue, suspension) without waiting weeks.
  // Refused with a live key. Does not touch the real daily-run bookkeeping.
  app.post("/payments/test/simulate-day", requireKey, async (req, res) => {
    if (!TEST_MODE) return res.status(403).json({ error: "only available with a sk_test_ key" });
    const d = String(req.query.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: "date=YYYY-MM-DD is required" });
    if (polling) return res.status(409).json({ error: "a poll is running — try again in a few seconds" });
    polling = true;                                   // keeps the regular poll out while the clock is moved
    const realClock = clock;
    const fakeNow = Date.parse(`${d}T${String(DAILY_HOUR).padStart(2, "0")}:30:00Z`) - TZ_OFFSET_MIN * 60000;
    clock = () => fakeNow;
    try {
      log(`🧪 simulating the daily run for ${d}`);
      const keys = await dailyRun({ record: false });
      const db = loadDb();
      res.json({ simulated: d, plans: keys.map(k => ({ key: k, status: progressText(db.plans[k]), label: statusLabel(db.plans[k]) })) });
    } catch (e) {
      res.status(500).json({ error: e.message });
    } finally {
      clock = realClock;
      polling = false;
    }
  });

  // Preview an email card in the browser: /payments/preview/installment?key=…
  app.get("/payments/preview/:kind", requireKey, (req, res) => {
    const logo = path.join(__dirname, "assets", "alsalama-logo.png");
    const logoSrc = fs.existsSync(logo) ? `data:image/png;base64,${fs.readFileSync(logo).toString("base64")}` : null;
    res.type("html").send(emails.renderCard(sampleCard(req.params.kind), { withLogo: !!logoSrc, logoSrc }));
  });
}

function sampleCard(kind) {
  const issue = { key: "ASAC-0", fields: { [CF_TRAINEE_NAME]: "Sample Trainee", [CF_TRAINEE_ID]: "TB-ASAC-00",
    [CF_REQUEST_TYPE]: { _links: { web: `${JIRA_BASE_URL}/servicedesk/customer/portal` } } } };
  const plan = buildPlan({ ...issue, fields: { ...issue.fields, [CF_TOTAL_COST]: 6900, [CF_DURATION]: 3, [CF_RELATIVE]: { value: RELATIVE_YES } } });
  plan.anchor = anchorFor(clock());
  plan.installments.forEach(i => { if (i.n > 1) i.due = addMonths(plan.anchor, i.n - 1); });
  const url  = "https://checkout.moyasar.com/invoices/sample";
  const back = { reminder: 0, overdue: GRACE_DAYS + OVERDUE_AFTER, suspended: SUSPEND_AFTER_DAYS }[kind];
  const inst = { ...plan.installments[1], url, due: back === undefined ? plan.installments[1].due : addDays(today(), -back),
                 overdueOn: kind === "suspended" ? today() : null };
  const inv  = { amount: inst.amount, url, installments: [2] };
  if (kind === "docs")     return docsCard(issue, null);
  if (kind === "received") return receivedCard(issue, { ...plan, installments: plan.installments.map(i => i.n === 1 ? { ...i, status: "paid" } : i) },
                                               { ...inv, installments: [1] }, { amount: plan.monthly, id: "pay_sample" });
  if (kind === "failed")   return failedCard(issue, plan, inv, "Insufficient funds");
  if (kind === "first")    return linkCard("installment", issue, { ...plan, anchor: null }, { ...inv, installments: [1] });
  if (back !== undefined)  return dueCard(kind, issue, plan, inst);
  return linkCard("installment", issue, plan, inv);
}

function start() {
  if (!PAY_ENABLED) return log("disabled (PAY_ENABLED=false)");
  if (!MOYASAR_SECRET_KEY && !PAY_DRY_RUN) {
    return warn("MOYASAR_SECRET_KEY not set — payments disabled. Set PAY_DRY_RUN=true to test without a key.");
  }
  try { loadDb(); } catch (e) {
    return console.error(`[Pay] ❌ ${DB_PATH} cannot be read (${e.message}) — payments NOT started. Fix or restore the file.`);
  }
  if (!MOYASAR_WH_SECRET) warn("MOYASAR_WEBHOOK_SECRET not set — webhook off, results arrive by polling only.");
  const mode = !MOYASAR_SECRET_KEY ? "NO KEY" : TEST_MODE ? "TEST" : "LIVE";
  log(`✅ ${PAY_DRY_RUN ? "DRY-RUN · " : ""}${mode} mode · ${PAY_PROJECT_KEY} · "${PAY_REQUEST_TYPE}" · ` +
      `installments · poll every ${POLL_INTERVAL / 60000} min · daily run ${String(DAILY_HOUR).padStart(2, "0")}:00 Riyadh`);
  if (!emails.CC_LIST.length) warn("CERT_CC_EMAILS / PAY_CC_EMAILS empty — payment emails go to the trainee only.");
  pollPayments();
  setInterval(pollPayments, POLL_INTERVAL);
}

module.exports = {
  mount, start, pollPayments, dailyRun, applyPayment, billingStatus, holdCertificateIfUnpaid,
  toMinorUnits, anchorFor, buildPlan,
  _setClock: fn => { clock = fn; },          // tests only
};
