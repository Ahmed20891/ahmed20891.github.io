# Alsalama Academy — Moyasar installment payments (ASAC)

Two files that plug into the certificate service:

| File | What it does |
|---|---|
| `payment-service.js` | Installment plans, Moyasar links, reminders, statuses, Jira fields |
| `payment-emails.js` | Bilingual (English / Arabic) branded email cards |

Both go next to `certificate-server.js`. They need no new npm packages (`nodemailer` is already installed).
The logo is read from `assets/alsalama-logo.png`, the same file the certificates use.

## How a training is billed

Every training is paid **monthly**:

- **Installments:** the number is `Training Duration In Months`, and the amount is `Total Training Cost` split evenly.
- **Discount:** 25% off when "relative working at the hospital" = Yes. This also adds the `discount_applied` label.
- **Locked price:** the price is fixed when installment 1 is created. The Academy verifies the relative field
  during *Academy Review*, before the ticket reaches *Waiting for Payment*.

Example: 6,900 SAR over 3 months with the discount = 3 × 1,725.00 SAR. Installment 1 is paid on **6 Dec**.

| When | What happens |
|---|---|
| Ticket enters **Waiting for Payment** | Installment 1 link → email + public comment + **Payment Link** field |
| Installment 1 paid (6 Dec) | → **Paid**. Month 1 = the nearest 1st of the month: paid on the 1st–15th → that month; 16th–31st → next month |
| 25 Dec, 09:00 | Installment 2 link (7 days before 1 Jan). It replaces the Payment Link |
| 1, 3, 5, 7, 9 Jan, 09:00 | Reminders every 48 h while unpaid |
| 11 Jan (due + 7 days grace + 3) | → **Payment Overdue** + email. Reminders continue every 48 h |
| Paid while overdue | → back to **Training In Progress** automatically |
| 31 Jan (due + 30) | → **Training Suspended** + email. Automatic reminders stop. If it's paid afterwards, the service comments and the Academy moves the ticket back manually |
| All paid | `fully_paid` label. Installments Paid = "3 of 3 paid · fully paid" |

**One link at a time:** the next installment's link only goes out once the previous one is paid. The trainee never has two open links.

**Each link stays valid until it's paid.** If one ever expires, a new link is sent at the next 09:00 run.

**Failed attempts:**
- **Installment 1:** the ticket goes to **Failed Payment** (`PAY_ON_FAILED=transition`). Paying the same link later moves it to Paid.
- **Later installments:** the ticket stays in Training In Progress. The trainee gets a "try again" email.

**Billing stops** when the ticket reaches any **Done-category** status. Two are excluded: Failed Payment and Clearance.
Unpaid installments are cancelled, and refunds go to Finance.

**Duration changes after the start:**
- **Extension:** extra months are added at the locked monthly price.
- **Reduction:** unpaid months beyond the new duration are removed.

**Pay the remaining balance:** staff add the label `pay_remaining` to **Payment Status Label**. Within 2 minutes:
- the current link is cancelled
- one link for everything unpaid replaces it in the Payment Link field, and goes out by email
- the label is removed automatically

**Documents Submission:** when a ticket enters that status, the trainee gets a card asking for the
*Health Checkup Report*, with a button to their portal request. If the ticket re-enters the status later, the card is sent again.

## What the ticket shows

| Field | Content |
|---|---|
| Payment Link (`14189`) | The current open link |
| Installments Paid (`14661`) | `1 of 3 paid · next: installment 2 · 1,725.00 SAR · due 01 Jan 2027`. Adds `· OVERDUE` / `· training suspended` when late |
| Amount Paid (`14662`) | `1,725.00 SAR of 5,175.00 SAR` |
| Total after discount (your new field, `PAY_CF_TOTAL_AFTER_DISCOUNT`) | Only with the relative discount: `5,175.00 SAR after 25% discount (was 6,900.00 SAR) · 3 × 1,725.00 SAR`. Empty otherwise |
| Payment Status Label (`14660`) | `discount_applied` + one of `installment_due`, `payment_up_to_date`, `payment_overdue`, `training_suspended`, `fully_paid`, `billing_stopped`. Other labels are left alone |

Useful filter: `project = ASAC AND "Payment Status Label" = payment_overdue`.

## Emails

Every event sends a card to the **trainee**, CC'd to `CERT_CC_EMAILS`, and posts the same message as a **public comment**.
The trainee's address comes from the reporter (or `CF_CONTACT_EMAIL` if that's set).

Card types:
- installment link
- remaining balance
- reminder
- overdue
- suspended
- payment received
- payment failed
- documents required

You can preview them in a browser on the server: `http://127.0.0.1:3006/payments/preview/first?key=<PAY_API_KEY>`.
Replace `first` with one of: `installment`, `reminder`, `overdue`, `suspended`, `received`, `failed`, `docs`.

## ERP / ZATCA

Each Moyasar invoice carries this metadata:
- `issue_key`, `trainee_id`, `trainee_name`
- `installment` ("2 of 3"), `installment_numbers`, `installments_total`, `kind`
- `amount_before_discount`, `discount_pct`
- `vat_rate`, `vat_included`, `net_amount`, `vat_amount`

## Certificate hold

Add one line at the top of `issueCertificate()` in `certificate-server.js`, after the "already issued" check:

```js
if (await payments.holdCertificateIfUnpaid(issueKey)) return { skipped: true, reason: "unpaid-installments" };
```

The certificate waits until every installment is paid; the service comments once that it's on hold. Paying updates
the ticket, so the next certificate poll picks it up.

## Admin

- `GET  /payments/health`: plans active / completed / stopped, last daily run
- `GET  /payments/issue/ASAC-30`: a ticket's full schedule and invoices (x-api-key)
- `POST /payments/poll-now`: run a poll now (x-api-key)
- `POST /payments/daily-now`: run the 09:00 job now (x-api-key)

### Testing a schedule without waiting (test key only)

`POST /payments/test/simulate-day?date=YYYY-MM-DD` runs the 09:00 job as if it were that date:
- **What it does:** sends the next link, reminders, Overdue and Suspended exactly as on that day.
- **Live key:** refused (`403`).
- **Bookkeeping:** the real daily run is not affected.

```powershell
$h = @{ "x-api-key" = "<PAY_API_KEY>" }
Invoke-RestMethod -Method Post "http://127.0.0.1:3006/payments/test/simulate-day?date=2026-12-25" -Headers $h
```

## Go-live checklist

1. **Test-mode scenarios passed:**
   - installment 1 paid
   - installment 1 declined → Failed Payment → paid
   - link 2, reminder, Overdue, paid → back to Training In Progress
   - Suspended
   - `pay_remaining`
   - Documents Submission
   - billing stopped by a Done status
2. **Fresh database for live:** stop the service. Rename `payments-db.json` → `payments-db.test.json`. Test-mode invoices
   can't be read with a live key, and they would log a warning every poll.
3. **`.env`:**
   - `MOYASAR_SECRET_KEY=sk_live_…`
   - `PAY_DRY_RUN=false`
   - `PAY_POLL_INTERVAL_MINUTES=2`
   - `CERT_CC_EMAILS=trainees@alsalamahospital.com`
   - `PAY_INVOICE_EXPIRY_DAYS=60`
4. **Run it as a Windows service** (NSSM or pm2), not in an open PowerShell window. Then it survives logoff and reboot.
5. **Back up `payments-db.json` daily**, for example with a Task Scheduler copy.
6. **Live smoke test:** a real request for 1 SAR × 1 month, paid with a real card. Then refund it in the Moyasar dashboard.
7. **Close or cancel the test tickets** in Jira.

## Webhook (optional)

Polling every 2 minutes is enough. For instant updates, expose only this path through the reverse proxy:

```nginx
location = /payments/moyasar/webhook {
    proxy_pass http://127.0.0.1:3006;
    client_max_body_size 64k;
}
```

In Moyasar → Webhooks:
- URL: `https://<host>/payments/moyasar/webhook`
- Events: `payment_paid` and `payment_failed`
- Secret Token: a random value, the same as `MOYASAR_WEBHOOK_SECRET` in `.env`
