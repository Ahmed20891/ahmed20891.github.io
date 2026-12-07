/**
 * ─────────────────────────────────────────────────────────────────────────────
 *  AL SALAMA ACADEMY — BILINGUAL EMAIL CARDS (English / Arabic)
 * ─────────────────────────────────────────────────────────────────────────────
 *  Used by payment-service.js. Every message is one branded card: Alsalama
 *  logo, a coloured accent for the kind of message, the English text, the same
 *  text in Arabic (right-to-left), the key details (name, trainee ID, request,
 *  amount, due date…) and one call-to-action button.
 *
 *  Built with tables and inline styles so it renders the same in Outlook,
 *  Gmail and mobile mail apps. The logo is embedded as an inline attachment
 *  (cid), because most mail clients block data: images.
 *
 *  Reuses the certificate service's SMTP settings from .env:
 *    SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM, CERT_CC_EMAILS
 * ─────────────────────────────────────────────────────────────────────────────
 */

const fs         = require("fs");
const path       = require("path");
const nodemailer = require("nodemailer");

const env = (k, d = "") => (process.env[k] ?? d).toString().trim();

const SMTP_HOST      = env("SMTP_HOST");
const SMTP_PORT      = parseInt(env("SMTP_PORT", "25"));
const SMTP_USER      = env("SMTP_USER");
const SMTP_PASS      = env("SMTP_PASS");
const SMTP_FROM      = env("SMTP_FROM", "noreply@alsalamahospital.com");
const HOSPITAL_NAME  = env("HOSPITAL_NAME", "Al Salama Hospital");
const HOSPITAL_AR    = env("PAY_HOSPITAL_NAME_AR", "مستشفى السلامة");
const ACADEMY_EN     = env("PAY_ACADEMY_NAME", "Alsalama Academy");
const ACADEMY_AR     = env("PAY_ACADEMY_NAME_AR", "أكاديمية السلامة");
const EMAILS_ENABLED = env("PAY_EMAILS_ENABLED", "true").toLowerCase() !== "false";

// Same CC list as the certificate emails unless PAY_CC_EMAILS is set
const CC_LIST = (env("PAY_CC_EMAILS") || env("CERT_CC_EMAILS"))
  .split(",").map(e => e.trim()).filter(Boolean);

const LOGO_FILE = path.join(__dirname, "assets", "alsalama-logo.png");
const LOGO_CID  = "alsalama-logo@academy";

const NAVY = "#16355e", GOLD = "#c0973f", INK = "#1a1a2e", MUTED = "#5a6675";
const TONES = {
  info:    { accent: "#0e9aa7", soft: "#e6f6f8", text: "#0e7c87" },
  success: { accent: "#2e7d32", soft: "#e8f5e9", text: "#1b5e20" },
  warning: { accent: "#c77700", soft: "#fff4e0", text: "#8a5300" },
  danger:  { accent: "#c62828", soft: "#fdecea", text: "#9b1c1c" },
};

const esc = s => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ─── CARD HTML ────────────────────────────────────────────────────────────────
//  card = { tone, titleEn, titleAr, name, introEn, introAr,
//           rows: [[labelEn, labelAr, value | [valueEn, valueAr]], …], button: { url, en, ar },
//           noteEn, noteAr, ref }
function renderCard(card, { withLogo = fs.existsSync(LOGO_FILE), logoSrc = `cid:${LOGO_CID}` } = {}) {
  const t = TONES[card.tone] || TONES.info;

  const rows = (card.rows || []).filter(r => r && r[2] !== undefined && r[2] !== null && r[2] !== "");
  const detailRows = rows.map((r, i) => {
    const bg = i % 2 ? "#ffffff" : "#f6f8fb";
    return `
      <tr>
        <td style="padding:10px 14px;background:${bg};border-bottom:1px solid #e6ebf2;width:44%;vertical-align:top;">
          <div style="font-size:12px;font-weight:700;color:${NAVY};">${esc(r[0])}</div>
          <div dir="rtl" style="font-size:12px;color:#7a8696;text-align:left;">${esc(r[1])}</div>
        </td>
        <td style="padding:10px 14px;background:${bg};border-bottom:1px solid #e6ebf2;font-size:14px;font-weight:600;color:${INK};vertical-align:top;word-break:break-word;">
          ${Array.isArray(r[2])
            ? `<div>${esc(r[2][0])}</div><div dir="rtl" style="font-size:13px;font-weight:500;color:${MUTED};text-align:left;">${esc(r[2][1])}</div>`
            : esc(r[2])}
        </td>
      </tr>`;
  }).join("");

  const button = card.button?.url ? `
    <tr><td align="center" style="padding:4px 28px 6px;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td align="center" bgcolor="${t.accent}" style="border-radius:8px;">
          <a href="${esc(card.button.url)}" target="_blank"
             style="display:inline-block;padding:14px 34px;font-family:'Segoe UI',Tahoma,Arial,sans-serif;font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:8px;">
            ${esc(card.button.en)}&nbsp;&nbsp;|&nbsp;&nbsp;<span dir="rtl">${esc(card.button.ar)}</span>
          </a>
        </td>
      </tr></table>
    </td></tr>
    <tr><td align="center" style="padding:8px 28px 18px;font-size:12px;line-height:1.7;color:#8b98a8;">
      If the button does not work, <a href="${esc(card.button.url)}" target="_blank" style="color:${t.accent};text-decoration:underline;">open this link</a>.
      <div dir="rtl">إذا لم يعمل الزر، <a href="${esc(card.button.url)}" target="_blank" style="color:${t.accent};text-decoration:underline;">افتح هذا الرابط</a>.</div>
    </td></tr>` : "";

  const note = (card.noteEn || card.noteAr) ? `
    <tr><td style="padding:0 28px 20px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td style="background:${t.soft};border-left:4px solid ${t.accent};border-radius:6px;padding:12px 14px;">
          ${card.noteEn ? `<div style="font-size:13px;color:${t.text};line-height:1.6;">${esc(card.noteEn)}</div>` : ""}
          ${card.noteAr ? `<div dir="rtl" style="font-size:14px;color:${t.text};line-height:1.8;text-align:right;margin-top:4px;">${esc(card.noteAr)}</div>` : ""}
        </td>
      </tr></table>
    </td></tr>` : "";

  const logo = withLogo
    ? `<img src="${logoSrc}" alt="${esc(HOSPITAL_NAME)}" height="64" style="display:block;height:64px;width:auto;border:0;"/>`
    : `<div style="font-size:22px;font-weight:800;color:${NAVY};">${esc(HOSPITAL_NAME)}</div>`;

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${esc(card.titleEn)}</title></head>
<body style="margin:0;padding:0;background:#eef2f7;font-family:'Segoe UI',Tahoma,Arial,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef2f7;">
<tr><td align="center" style="padding:28px 12px;">
  <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"
         style="width:100%;max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #dde4ee;">

    <tr><td style="height:6px;line-height:6px;font-size:0;background:${t.accent};">&nbsp;</td></tr>

    <tr><td align="center" style="padding:24px 28px 8px;">${logo}</td></tr>
    <tr><td align="center" style="padding:0 28px 18px;font-size:12px;letter-spacing:1px;color:#8b98a8;text-transform:uppercase;">
      ${esc(ACADEMY_EN)} &nbsp;·&nbsp; <span dir="rtl">${esc(ACADEMY_AR)}</span>
    </td></tr>

    <tr><td style="padding:0 28px;">
      <div style="font-size:22px;font-weight:800;color:${NAVY};line-height:1.3;">${esc(card.titleEn)}</div>
      <div dir="rtl" style="font-size:22px;font-weight:800;color:${NAVY};line-height:1.5;text-align:right;">${esc(card.titleAr)}</div>
      <div style="height:3px;width:64px;background:${GOLD};border-radius:2px;margin:12px 0 0;"></div>
    </td></tr>

    <tr><td style="padding:18px 28px 6px;font-size:14px;line-height:1.7;color:${INK};">
      Dear ${esc(card.name || "Trainee")},<br/>${esc(card.introEn)}
    </td></tr>
    <tr><td dir="rtl" style="padding:6px 28px 18px;font-size:15px;line-height:1.9;color:${INK};text-align:right;">
      مرحباً ${esc(card.name || "")}،<br/>${esc(card.introAr)}
    </td></tr>

    ${detailRows ? `<tr><td style="padding:0 28px 22px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"
             style="border:1px solid #e6ebf2;border-radius:8px;border-collapse:separate;overflow:hidden;">
        ${detailRows}
      </table>
    </td></tr>` : ""}

    ${button}
    ${note}

    <tr><td style="background:#f6f8fb;border-top:1px solid #e6ebf2;padding:16px 28px;">
      <div style="font-size:12px;font-weight:700;color:${NAVY};">${esc(HOSPITAL_NAME)} — ${esc(ACADEMY_EN)}</div>
      <div dir="rtl" style="font-size:12px;font-weight:700;color:${NAVY};text-align:right;">${esc(HOSPITAL_AR)} — ${esc(ACADEMY_AR)}</div>
      <div style="font-size:11px;color:#8b98a8;margin-top:8px;">
        This is an automated message — please do not reply.${card.ref ? ` Ref: ${esc(card.ref)}` : ""}
      </div>
      <div dir="rtl" style="font-size:11px;color:#8b98a8;text-align:right;">هذه رسالة آلية — يرجى عدم الرد عليها.</div>
    </td></tr>

  </table>
</td></tr>
</table>
</body></html>`;
}

// Plain-text part, for clients that block HTML and for spam scoring
function renderText(card) {
  const lines = [
    card.titleEn, card.titleAr, "",
    `Dear ${card.name || "Trainee"},`, card.introEn, "",
    `مرحباً ${card.name || ""}،`, card.introAr, "",
    ...(card.rows || []).filter(r => r && r[2]).map(r => `${r[0]} / ${r[1]}: ${[].concat(r[2]).join(" / ")}`),
  ];
  if (card.button?.url) lines.push("", `${card.button.en} / ${card.button.ar}: ${card.button.url}`);
  if (card.noteEn) lines.push("", card.noteEn);
  if (card.noteAr) lines.push(card.noteAr);
  lines.push("", `${HOSPITAL_NAME} — ${ACADEMY_EN}`, "This is an automated message — please do not reply.");
  return lines.join("\n");
}

// ─── SENDING ──────────────────────────────────────────────────────────────────
let transport = null;
function getTransport() {
  if (transport) return transport;
  const config = {
    host: SMTP_HOST, port: SMTP_PORT, secure: SMTP_PORT === 465,
    name: "alsalamahospital.com", requireTLS: SMTP_PORT === 587,
    tls: { rejectUnauthorized: false },
    connectionTimeout: 10000, greetingTimeout: 8000, socketTimeout: 10000,
  };
  if (SMTP_USER && SMTP_PASS) config.auth = { user: SMTP_USER, pass: SMTP_PASS };
  transport = nodemailer.createTransport(config);
  return transport;
}

/** Sends one card. Never throws — returns true when the relay accepted it. */
async function sendCard({ to = [], cc = CC_LIST, subject, card, dryRun = false, log = console.log, warn = console.warn }) {
  const toList = to.filter(Boolean);
  const ccList = cc.filter(e => !toList.map(x => x.toLowerCase()).includes(e.toLowerCase()));
  const recipients = toList.length ? toList : ccList;                  // no trainee address → CC still informed
  const ccFinal    = toList.length ? ccList : [];

  if (!EMAILS_ENABLED) return false;
  if (!recipients.length) { warn(`email "${subject}" not sent: no recipient`); return false; }
  if (dryRun) { log(`[dry-run] email "${subject}" → ${recipients.join(", ")}${ccFinal.length ? ` (cc ${ccFinal.join(", ")})` : ""}`); return true; }
  if (!SMTP_HOST && !transport) { warn(`email "${subject}" not sent: SMTP_HOST is not set`); return false; }

  const withLogo = fs.existsSync(LOGO_FILE);
  try {
    const info = await getTransport().sendMail({
      from:    `"${HOSPITAL_NAME} — ${ACADEMY_EN}" <${SMTP_FROM}>`,
      replyTo: `"Do Not Reply" <${SMTP_FROM}>`,
      to:      recipients.join(","),
      cc:      ccFinal.length ? ccFinal.join(",") : undefined,
      subject,
      html:    renderCard(card, { withLogo }),
      text:    renderText(card),
      attachments: withLogo ? [{ filename: "alsalama-logo.png", path: LOGO_FILE, cid: LOGO_CID }] : [],
    });
    log(`✉️  "${subject}" → ${recipients.join(", ")}${ccFinal.length ? ` (cc ${ccFinal.join(", ")})` : ""} — ${String(info.response || "sent").trim()}`);
    return true;
  } catch (e) {
    warn(`email "${subject}" to ${recipients.join(", ")} failed: ${e.message}`);
    return false;
  }
}

module.exports = {
  sendCard, renderCard, renderText, CC_LIST,
  _setTransport: t => { transport = t; },   // tests only
};
