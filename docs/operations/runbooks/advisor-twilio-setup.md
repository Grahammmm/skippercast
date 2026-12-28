# Runbook: put the Text Advisor on a new Twilio number

**When:** launching texting on a number bought from Twilio, with no Mac relay. To move an existing number to Twilio instead, use [port to Twilio](advisor-port-to-twilio.md).
**Owner:** repository owner. Every step needs the owner's Twilio, GitHub or phone. An agent can run the checks marked *check* and prepare the texts to paste.
**Time and cost:** about two hours of work spread over 1.5 to 2.5 weeks, mostly waiting for Twilio's reviews. $4.50 for the brand, $15 for the campaign review, then about $3 a month plus a charge per message (sole proprietor, read 2026-12-21; check the console before paying).
**Background:** [03 § Twilio adapter](../../plans/text-advisor/03-channels.md). Twilio facts below come from its help pages, read 2026-12-21, and have not been seen on our own number yet. Console labels move; look for the named setting.

Before step 6 the only text sent is the one to yourself in step 5. Keep every token in a password manager and enter it only at a prompt.

## 1. Account and registration

- [ ] Create the Twilio account in the owner's name, turn on two-factor authentication, add billing.
- [ ] Messaging → Regulatory Compliance → Onboarding. Without an EIN, choose **Sole Proprietor**: own legal name and address, and a code sent to your own mobile, answered within 24 hours. It allows one campaign, one number and about 1,000 message segments a day to T-Mobile. An EIN rules this route out; then choose **Low Volume Standard** with the business name and EIN exactly as on the IRS letter (CP 575).
- [ ] A new company: the EIN can take 30 to 90 days to reach the databases behind the brand check. If the brand fails for that reason, send Twilio support the CP 575 letter; that appeal usually takes 5 to 7 business days and has a fee ([brand approval](https://help.twilio.com/articles/4405758341659), read 2026-12-22).
- [ ] Register the brand as **SkipperCast**.

## 2. Number and opt-out words

- [ ] Buy one local number with SMS and MMS.
- [ ] Create a Messaging Service named SkipperCast and add the number to its sender pool.
- [ ] Service → Integration: **Defer to sender's webhook**.
- [ ] Service → Opt-Out Management: turn on **Advanced Opt-Out**. This is one-way; only Twilio support can turn it off.
  - Remove `YES` from the opt-in words, because people answer YES to confirm a report. Keep every default opt-out word, `REVOKE` included.
  - Optional, not needed for launch: Spanish. Without it our own code answers these words. Opt-out `ALTO` and `PARAR`, opt-in `EMPEZAR`, help `AYUDA`. Do not add `CANCELAR` (it withdraws a catch report) or `BAJA` (a place people fish).
  - Paste the STOP and HELP replies from `catalog/advisor/strings.json` (`stop_done`, `help`). Give START (and EMPEZAR) one short line of their own ("SkipperCast: you're resubscribed. …"): our welcome also goes out, and the same text twice looks broken.

## 3. Pages

Twilio's reviewers open the first two pages and look for how people opt in. Texts link to the port and species pages.

- [ ] The privacy page names SkipperCast, says what we keep and for how long, says that mobile numbers and the consent to texts are not sold or shared for marketing ("We do not sell or share your SMS opt-in data …"), and gives the message frequency and "message and data rates may apply".
- [ ] The terms page gives the program name and what it does, message frequency, "message and data rates may apply", STOP and HELP in bold, a contact, a link to the privacy page, and "Carriers are not liable for any delayed or undelivered messages".
- [ ] The launch port pages are public (`PUBLIC_PAGES_ENABLED`, which the deploy workflow passes on), and so are the eight species pages. A text links only to pages that are open: for other ports it links to the map, and for other fish's rules to CDFW. The port pages show the number with the consent line only while texting is on and replies are on (step 6, block D).
- [ ] *Check:* `node scripts/advisor/preflight.mjs` passes item 19 except the button, and finds nothing missing for item 15. It only looks for words there, so read both pages against this list yourself.

## 4. Campaign

- [ ] Register the campaign on the Messaging Service with the text in [the 10DLC package](advisor-port-to-twilio.md#10dlc-package). Paste it as written.
- [ ] The site shows the number only once replies are on, so the reviewers cannot see the opt-in. Add a public link to a screenshot of it under the opt-in text. [Twilio asks for one](https://help.twilio.com/articles/11847054539547) when the page is not public yet.
- [ ] Wait for **Approved**: Twilio says up to 5 business days. If it is rejected, fix what the rejection names and send it again. Texts sent before approval are blocked by the carriers.

## 5. Secrets and the account check

- [ ] See which secrets already exist: `gh secret list`. Leave an existing `ADVISOR_PHONE_KEY` alone: a new one makes every stored number unreadable. Set the missing ones, each at its own prompt: `ADVISOR_PHONE_KEY`, `ADVISOR_WEBHOOK_TOKEN`, `ANTHROPIC_API_KEY`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_FROM` (the number, `+1` and ten digits). [How each is made](../../plans/text-advisor/11-testing-rollout.md#d-secrets-gh-secret-set-name-the-value-on-standard-input).
- [ ] Twilio → the number → Messaging configuration → **A message comes in**: Webhook, HTTP POST, `https://skippercast.com/api/advisor/inbound/twilio/<ADVISOR_WEBHOOK_TOKEN>#rc=3&rp=all`. No `www` and no slash at the end, or the signature check fails. Keep the ending: with it Twilio tries again when our site could not save a text; without it that text is lost, and it may be an opt-out. Leave the status callback empty.
- [ ] *Check* the account without sending anything:

  ```bash
  read -rs TWILIO_AUTH_TOKEN; export TWILIO_AUTH_TOKEN
  export TWILIO_ACCOUNT_SID=AC...   # yours, from the Twilio home page
  node scripts/advisor/relay-check.mjs --twilio --no-send
  ```

- [ ] After step 4 is approved, send yourself one text: set `TWILIO_FROM` the same way and run it with `--to` and your mobile number instead of `--no-send`. PASS means Twilio accepted the text; check that it arrives.

## 6. Switch on

Wait for each deploy to turn green before the next block. Replace `+18055550100` with your number. Keep the secret `ADVISOR_WEB_INVITE`: it keeps the old web chat private, and `ADVISOR_TEXTING_OPEN` lets texting run beside it.

```bash
# A. Settings. Replies are off before anything opens.
gh variable set ADVISOR_REPLIES_ENABLED --body false
gh variable set ADVISOR_CHANNEL --body twilio
gh variable set ADVISOR_NUMBER --body +18055550100
gh variable set ADVISOR_TEXTING_OPEN --body true
gh variable set ENABLE_ADVISOR --body true
gh workflow run deploy-cloudflare.yml --ref main -f action=deploy

# B. On, but silent: texts are stored, nothing is sent, and the pages do not show the number yet.
gh variable set TEXT_ADVISOR_ENABLED --body true
gh workflow run deploy-cloudflare.yml --ref main -f action=deploy

# C. Admin, Rules, california-central: on each row marked Due, open the source and "Review restrictions", then press
#    "Checked, no change" or edit it. Then run the check and fix every FAIL first. Item 11 (skippers) may stay red: it
#    needs texting on. The check cannot see a wrong webhook address; the first text in step 7 does.
read -rs SKIPPERCAST_SESSION; export SKIPPERCAST_SESSION   # paste the admin session cookie; it is not shown
node scripts/advisor/preflight.mjs --stage dark

# D. Replies on. Texts stored in B are not answered later.
gh variable set ADVISOR_REPLIES_ENABLED --body true
gh workflow run deploy-cloudflare.yml --ref main -f action=deploy
```

## 7. Test from a phone

Text the number from a phone that has never texted it, and count the replies. No reply to `hi` within a minute usually means a wrong webhook address or token (step 5).

| Text | Expect |
| --- | --- |
| `hi` | one text, asking for a YES to 18+ and the terms |
| `YES` | a link to save the number, and the answer to `hi` |
| `HELP` | one reply, from Twilio |
| `what's biting in Morro Bay` | an answer; every link in it opens |
| a clear photo of a common fish, such as a lingcod | an ID with the current rule |
| `STOP`, then `hi` | one confirmation, then nothing |
| `START` | two replies: Twilio's line and our welcome |
| `ALTO`, then `EMPEZAR` | one Spanish confirmation, then our Spanish welcome (and Twilio's own line, if you added Spanish in step 2) |
| `FORGET ME`, then `DELETE` | asks, then confirms |

- [ ] Workers Logs shows `advisor_twilio_dropped` with `help-answered` for HELP.
- [ ] Record the date and the result in [03 § Twilio adapter](../../plans/text-advisor/03-channels.md) under "STOP/HELP forwarding".

## 8. Switch off

```bash
gh variable set ADVISOR_REPLIES_ENABLED --body false
gh workflow run deploy-cloudflare.yml --ref main -f action=deploy
```

Texts are then stored and not answered; STOP is still honoured. For a security problem set `TEXT_ADVISOR_ENABLED` to `false` instead: every advisor address answers 404, and Twilio still handles STOP itself.
