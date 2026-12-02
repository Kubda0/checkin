# Check-in

A web page where a person enters their name, email, and friends' emails, then picks check-in times (every day at a time, or once on a date). Checking the box any time before a check-in is due counts. If the box isn't checked by the due time, the person gets a "you forgot" email. If it's still not checked 15 minutes later, their friends get an email saying they missed a scheduled check-in. The emails never include the check-in times.

No logins: signing up creates a private link (`https://checkin.alunazee.org/#<token>`). Anyone with the link can use and change that page.

## How it works

- **Amplify Hosting**: the single page in `web/`, manual zip deploys, at `checkin.alunazee.org`.
- **API Gateway HTTP API + `ApiFn` Lambda**: sign up, add/remove times, check in, edit settings, delete.
- **DynamoDB** `People` table: one item per person, keyed by the private token. Check-in times are a map inside the item.
- **`WorkerFn` Lambda**, run every minute by EventBridge: scans the table, sends the reminder at the due time and the friend alert 15 minutes later, unless the box was checked.
- **SES** sends email from `checkin@alunazee.org`. The stack verifies the `alunazee.org` domain in SES and adds the DKIM records to Route 53.

`lambda/schedule.mjs` holds the timing rules; `npm test` runs its tests.

## Deploy

```sh
npm install
npx cdk bootstrap        # only if this account/region isn't bootstrapped yet
./deploy.sh              # backend + web page
./deploy.sh --web-only   # just the web page after editing web/index.html
```

If `alunazee.org` is already a verified identity in SES, the deploy fails on `DomainIdentity`. In that case deploy with `npx cdk deploy -c createSesIdentity=false` (or set it to `"false"` in `cdk.json`).

### SES sandbox (for testing)

A new SES account is in the sandbox: it can send only to verified addresses. For the test, verify every address you'll use (yours and the test "friends"):

```sh
aws sesv2 create-email-identity --email-identity someone@example.com --region us-west-2
```

Each address gets a link to click. To email anyone, request production access in the SES console.

## Later ideas

- Text messages instead of / in addition to email (needs a registered toll-free number in AWS End User Messaging SMS, and friends opting in).
- Replying to the reminder (text or email) counts as checking in.
- Friends confirm they agree to be contacts before alerts can go to them.
- Tell friends when the person checks in after an alert went out.
- Un-check a box checked by mistake.
- Clean up one-time check-ins after they're done.
