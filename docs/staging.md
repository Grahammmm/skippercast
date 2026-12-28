# The staging copy

A second SkipperCast for testing, on a separate, free Cloudflare account that holds nothing else. Features are tried there from start to finish before they reach a real member. It can't touch the live site, its data or its address.

[cloudflare.md](cloudflare.md) calls the live Worker's own workers.dev address "the staging URL". That is an older use of the word: it is the live site under a second name. This page is about the separate copy.

| | Live | Staging |
| --- | --- | --- |
| Cloudflare account | The live one | The test one |
| Worker | `skippercast` | `skippercast-staging` |
| Database (D1) | `skippercast` | `skippercast-staging-2` |
| Bucket (R2) | `skippercast-feeds` | `skippercast-feeds-staging` |
| Private bucket (R2) | `skippercast-advisor-media` | `skippercast-private-staging` |
| Queues | `skippercast-trip-checks`, `skippercast-trip-checks-dlq` | the same names with `-staging` |
| Timer | Every 15 minutes | Every 15 minutes |
| Address | skippercast.com | One workers.dev address, no domain |
| Forecasts | Its own bucket | Read from skippercast.com over https |
| Sends messages | Web push | Nothing. Letters to example.com go into its own database (`server/staging-outside.ts`) |
| Text advisor | Its own switch | Off: the private bucket brings none of its settings, queues or keys |
| Terms, trip page, free limits | Off | On, with the stand-in terms (`SWITCHES` in `scripts/staging/plan.mjs`) |
| Deployed by | A merge to `main` | A push to the branch `staging` |

## How it works

- `scripts/staging/plan.mjs` makes the config with the same code as the live deploy, then checks it against a written list. A production name, a route, a domain, an unknown binding, key or variable is refused.
- `scripts/staging/account.mjs` checks the account before anything is made in it: it must be the approved one (the SHA-256 of its id stands in that file), every Worker there must end in `-staging`, there must be no domain, and it must not be the live account. Then it makes the database, the two buckets and the queues if they are missing.
- `server/staging.ts` wraps the live Worker's code, which is not changed. The code sees only the bindings and keys on the list, so a sending key typed into the dashboard has no effect. It reads the live site's public feeds. A file in staging's own bucket counts only while the object `staging/test-feeds-on` is in that bucket too. The app itself can write and list nothing there.
- Every page carries the line "Test copy. Not for trip planning." Every answer, and `robots.txt`, tells search engines to stay away.

**What R2 may use.** The test account has a card on file, and above R2's free month (10 GB, 1 million writes and lists, 10 million reads) Cloudflare bills it. So before every deploy `account.mjs usage` reads what is stored in all buckets together and stops at 50%. It also stops at 50% of the operations when its key may count them, which needs the right **Account Analytics, read**. Without that right the Worker's own limit holds: 100,000 reads a day, at most 3.1 million a month. Without the switch below, the Worker asks the feed bucket one thing a minute. The private bucket is asked once for each page or call that can show a boat (`restoredGuard` in `server/fleet/erase.ts`), and a few times by each timer run. Those reads count toward the same 100,000. Once a week the timer also runs the advisor's clean-up of old private files, because that bucket is there. So it stays far below any of this. Keep test files small and delete them after the test.

**Made-up forecasts.** Put the file in the staging bucket under its own name, such as `conditions/latest.json`, and an object named `staging/test-feeds-on` beside it (any content). Within a minute staging reads that file before the live one, and `/deploy.json` says `"test_feeds":true`. Delete both afterward. While the switch is on, a deploy's read-back stops, because no forecast would prove anything. Every feed answer also says where it came from: its `ETag` starts with `"live-` or `"test-`, also when a cache answers after the switch is off.

## First deploy

These steps need the test account and its keys.

1. In the test account's dashboard, open **Workers & Pages** once. That gives the account its workers.dev name.
2. Open **R2** once and switch it on. Choose no paid plan.
3. Check that the account's token can edit Workers scripts, D1, R2 **and Queues**.
4. Check that the six names are in the repository's secrets (names only): `gh secret list --repo Grahammmm/skippercast | grep BP_TEST_`. Expect `BP_TEST_CLOUDFLARE_ACCOUNT_ID`, `BP_TEST_CLOUDFLARE_API_TOKEN`, `BP_TEST_PHONE_HASH_KEY`, `BP_TEST_LINK_SIGNING_KEY`, `BP_TEST_SESSION_SIGNING_KEY` and `BP_TEST_TEST_CALLER_KEY`.
5. Start the branch from this one: `git fetch origin && git push origin origin/claude/k-24-staging:refs/heads/staging`.
6. **The first run only looks.** While `APPROVED` in `scripts/staging/account.mjs` is empty, the run stops with one sentence: the account's fingerprint, how many Workers, databases, buckets and queues it holds, and what R2 has used. It makes nothing. A new test account holds nothing, or only things that end in `-staging`. If that is so, put the fingerprint in `APPROVED`, have it reviewed, and push to `staging` again. From then on any other account is refused. Done on December 22, 2026: the account held nothing, and its fingerprint is in the file.
7. Follow the run named **Deploy the staging copy**: `gh run list --repo Grahammmm/skippercast --workflow deploy-staging.yml --limit 1`. It ends green only when the address answers with that commit.
8. Get the address from the test account's dashboard, under **Workers & Pages**, `skippercast-staging`. The job log hides it, because the log is public.

After the read-back every run proves the two things only a real account can show (`scripts/staging/prove.mjs`):

- **Somebody who signed in on staging isn't signed in on the live site.** It makes a person with a passkey on staging, accepts the terms, saves a trip, finds it there, and asks the live site for that person's trips: the answer must be 401. Then it deletes the person. That the trip isn't in the live database is not shown by this answer. It follows from the account: `account.mjs` stops in any other than the approved one, which holds no live database, and `plan.mjs` binds one database, by the id found there.
- **Staging reads the live forecast but can't publish to it.** It puts the live forecast with a made-up `run_id` and the switch `staging/test-feeds-on` in the staging bucket, waits until staging shows it, and checks that skippercast.com doesn't. Then it deletes both and waits for the live forecast.

To read this without a deploy, push the staging commit to the branch `staging-read`. Its job only reads: it prints the same lines and the minutes whose 99th percentile is over 10 ms. Cloudflare doesn't give the longest call. It prints the last three daily truth checks: the share answered, and each reason with the number of trips it left without an answer. It also prints the Coast Guard's Morro Bay report three times: as weather.gov has it now, as staging stored it, and what the made-up trip `staging-trip-1` says of it. Staging's time there is the one its timer was due. A read that failed leaves the older time. The timer tries to read the file before it queues its checks, so when that time and the latest recorded check's slot and end are all in one quarter hour, the read was too. A check without news stores no new assessment, so that one can be older; the line says from which report it is.

### The watched-trip proof

`scripts/staging/watched.mjs` plays two safety failures through on the deployed version, by its real timer. To start it, push the deployed commit to a third branch: `git push origin <commit>:refs/heads/staging-watch`. It deploys nothing, stops when another commit is running, and takes up to four and a half hours. A push to `staging` waits until it is over.

The forecast is the live one. On a rough day it lets no trip be "within", and the proof needs that to show later that a call stops. So it gives its own three trips, right after they are saved, limits that no sea reaches (200 knots, 100 feet). Fog or a thunderstorm in the forecast still ends it: then run it on another day.

1. Three made-up people save trips and get their first letter. The link in one is opened by somebody who isn't signed in: the numbers first, the result only after the terms are ticked.
2. A made-up gale warning, and a member who launches in it and can't be reached. The calls must stop, for that member's trip and that reason. Another member's page and letter must take the call back within an hour of the launch. An admin can't start again before the staged tests are written down.
3. The same with a made-up Coast Guard restriction. The hour counts from the end of the 45 minutes in which it had to reach him.

**What it doesn't show:** a real phone or a real letter, because the times of the staged tests are made up, and the closed sale, because nothing is on sale on staging. The tests show that one.

### The erase proof

`scripts/staging/erase.mjs` has a made-up boat erased on the deployed version and looks for it everywhere. To start it, push the deployed commit to a fourth branch: `git push origin <commit>:refs/heads/staging-erase`. It deploys nothing, stops when another commit is running, and takes about 80 minutes. Nearly all of that is the wait for the app's last receipt. A push to `staging` waits until it is over.

1. Two made-up boats of one operator, A and B, are put into every table that can hold a boat, the private bucket (photos and an export), a feed file, and the files of a made-up computer of ours: GitHub's machine, with the same files that the tests use, the archive and the private map among them. Both have a page and stand in the site map. If A isn't in all of these at first, the proof stops.
2. A made-up admin erases A in the app. The hour runs from the app's answer.
3. The computer's side runs the real program (`skippercast.fleet.erase`) and sends its receipts. The files that it leaves to a person are read before the admin signs for them. The feed file is cleared with the real `--feeds`.
4. Within 60 minutes A must be in no table, object, feed or file, its page must answer 404, and it must be out of the site map. B must be exactly as it was.
5. The attempts to store A that worked before the erase are made again. The Worker and the collector must refuse them.
6. The app must call the erase finished. Its receipt for saved pages comes with the first quarter hour after the hour, so that is 60 to 75 minutes after the erase. The job prints both times. The hour is about what can be seen, not about this receipt.

**The door for that computer.** The app takes such calls only from a GitHub identity of `main`, and that is unchanged; this job never asks for one. The staging wrapper has three paths of its own under `/staging/jobs/` (`server/staging-door.ts`): the list, the receipts, and an attempt to store a boat. They call the app's own code and need `TEST_CALLER_KEY`. Without it they answer 404. The live Worker doesn't have them.

**What it doesn't show:**

- Real radio data, and our real computer with its real archive. The files are made up, and there is no radio listener that writes while they are cleared.
- That the app refuses anybody but `main`'s job, because the door goes past that check. The tests show that one.
- Git's history, the old versions of a feed in storage, and backups of the database. An erase leaves those to their fixed times, and the app says so.
- Posts on Instagram and Facebook. The made-up boats have none.
- A person's judgment. A program reads the made-up papers in his place.

After an erase our computer refuses the boat, but a radio that still sends its name puts its number on the list for a person (`erase-by-hand.json`). The proof says so, and checks that nothing else of the boat is there.

Each run has boats with names and numbers of its own, made from its random mark, so it can't meet a tester's boat or the ones the tests use. The last step takes away everything with that mark, B too, also after a cancelled run: rows, objects, the feed file and its switch, the admin, and A's keys on the do-not-collect list and on its copy in the private bucket. If GitHub's machine itself is lost, the next proof does it, three hours later at the earliest. While it runs, made-up feeds are switched on. It doesn't start while somebody else's are.

**Messages that go nowhere.** Everything the app asks of the outside goes through `server/staging-outside.ts`. Only reads leave. A letter that the app hands to Postmark is written into `staging_letters` and goes no further; an address that isn't at example.com is refused, so nobody can sign in by email there. A row in `staging_outside` can stand in for the NWS warnings or the Coast Guard's file until its time is over.

Don't start it while somebody is testing: for that time all of staging sees the made-up warning, and the calls stop for everybody there. Everything a run makes carries its random mark, and the last step takes away what has that mark, also after a cancelled run: the people and trips, the stops, checks and staged tests on the admin's safety page, and the stored bar report, which the next timer run reads anew from the Coast Guard. If GitHub's machine itself is lost, the next proof does it, six hours later at the earliest. Nobody else's trip or warning is touched. While another proof, a stop or somebody's made-up warning stands, a proof doesn't start.

### The last step of a deploy

The last step prints how long the calls compute (the free plan allows 10 ms for each request) and how the clock test stands. The person `staging-clock` has one trip that no deploy moves. The 288 quarter hours before its start are known beforehand: `over` says how many have passed, `checked` how many of them have a check that ended in that same quarter hour, `first_missing` the first without one. The proof is 288, 288 and nothing missing. `last_claimed` is the quarter hour the timer last began, never more than 15 minutes ago. It says that the timer ran, not that the messages were sent.

### If the first deploy stops

| The sentence | What to do |
| --- | --- |
| "Staging isn't set up yet" | A key is missing. Step 4. |
| "has no workers.dev name yet" | Step 1. |
| Cloudflare answered 403 when asked to list or make a queue | The token has no right to Queues. Step 3. |
| Cloudflare answered 403 when asked to list buckets | R2 isn't switched on, or the token has no right to it. Steps 2 and 3. |
| "no test account is approved yet" | Step 6. |
| "this isn't the approved test account" | The stored key opens another account than the one that was approved. Stop. Nothing was made. |
| "R2 is at ...% of its free month" | Delete test files in the staging bucket, or wait for the next month. Don't raise the limit: above the free month it costs money. |
| "its forecast didn't come from the live site" | An older made-up answer is still in a cache. Wait ten minutes and run again. If it says so again, look at the `ETag` of `/feeds/conditions/latest.json`: without a mark, the wrapper isn't in front of the app. |
| "Staging's erase: ... the erased boat is still in ..." | The erase left something, or it took more than an hour. The sentence names the place. |
| "Staging proof: ..." | The new version is up, but a proof failed. Read the sentence. If it says that the live site shows the made-up forecast, stop everything and look at once. |
| "made-up feeds are switched on" | Delete `staging/test-feeds-on` in the staging bucket, wait a minute and run again. |
| "its forecast isn't the live site's" | Staging can't read the live feed, or the live site was publishing just then. Run again. |
| "this isn't the test account", "this is the live account" | The stored key opens the wrong account. Stop. Nothing was made. Its owner stores the right one. |
| "Staging refused: ..." with a name | That name isn't on the list. If a feature really needs it, add it to the list in `server/staging.ts` or `scripts/staging/plan.mjs` in that feature's pull request. |

## Deploying again

Push to `staging`. Nothing else deploys it: not a pull request, not `main`, not a schedule. GitHub gives the keys to no fork, and only people who can push to this repository can push to `staging`. Merge only our own branches into it.

**Which version is running:** open `/deploy.json` on the staging address. It answers `{"service":"SkipperCast test copy","staging":true,"commit":"...","test_feeds":false}`.

**Going back:** push the earlier content again (see "Taking a branch out"), or pick the earlier version in the test account's dashboard. Not one from before the second database (December 27, 2026). The database isn't rolled back.

## Several branches together

The `staging` branch is made from this branch plus the feature branches under test. The feature branches are only read, and nothing goes from `staging` to `main`.

```bash
git fetch origin
git worktree add --detach ../skippercast-staging origin/claude/k-24-staging
cd ../skippercast-staging
git merge --no-ff --signoff -m "Staging: add K-04" origin/claude/k-04-bar-report
git merge --no-ff --signoff -m "Staging: add K-03" origin/claude/k-03-trip-clock
# Fix conflicts here, never in the feature branches. Then run the tests those branches touch.
git merge -s ours --signoff -m "Staging: replace the last mix" origin/staging   # leave out the first time
git push origin HEAD:refs/heads/staging
```

The `-s ours` line keeps the new mix exactly as built and only records the old one as its past, so a plain push works. Never force the push.

- **K-02, K-03 and K-04.** K-03 and K-04 each contain K-02 already, so K-02 isn't merged by itself. Tried on December 22, these files conflicted: `tests/test_alert_policy.mjs` (K-04 with `main`: keep both sides), then `server/trips.ts`, `release/rebuild-a/guest.json` and two files in `drizzle/meta/` (K-03 with K-04).
- **`release/rebuild-a/guest.json`** pins the exact site build, so every mix needs its own. Run `pnpm build`. It stops, because the pins are old. Then put the new values in the file and build again: `jq -r .build dist/client/precache.json` for `build`, and `(cd dist/client && sha256sum sw.js _headers precache.json data/home-ports.json regions/index.json)` for `base`.
- **Two database changes with the same number.** K-03 and K-04 both start at `0025`. Keep both `.sql` files. In `drizzle/meta/_journal.json` keep both entries, K-04's as `idx` 25 and K-03's as 26. For `drizzle/meta/0025_snapshot.json` take either side: it is only used to write new changes.
- **When a change gets a new number later,** the staging database has already run it under the old name and would run it again and stop. Give staging a new database: another name for `DATABASE` in `scripts/staging/plan.mjs`, the same in the workflow, reviewed. The next deploy makes it, empty, with the made-up people, and leaves the old one alone. That was done on December 27, 2026: `skippercast-staging` is the first one. **Keep it until the second one has proved itself**, and never deploy a commit from before that day: it would run its steps on the first one.

**Taking a branch out:** build the mix again without it, with the same commands. If that branch changed the database, staging needs a new one, as above.

## Made-up people

`scripts/staging/seed.sql` runs after each deploy. It puts back three made-up people and four trips with dates in the coming days, and touches nothing else. Nobody can sign in as them. To use the app, make a passkey on staging.

## What it may never hold

- A real member, trip, place, phone number or email address, or a copy of any live data or backup.
- A production key, or any key that can send a text, an email, a push or a post, or take a real payment.
- A domain or a route.
- Anything that costs money. It fits the free plan: 100,000 requests a day, 10 milliseconds of computing per request, 10,000 queue operations a day.

### The forced red morning

`scripts/staging/truth.mjs` makes the daily truth check fail once, by staging's own timer. To start it, push a commit whose `server/` is the deployed one to a fifth branch: `git push origin <commit>:refs/heads/staging-truth`. It deploys nothing, prints the commit that is running, and takes 20 to 50 minutes, between 5 am and 10 pm Pacific. A push to `staging` waits until it is over.

1. Today's own result must be green.
2. Halibut goes out of staging's copy of the season rules, and today's result is taken away. The next quarter hour must say red, name halibut, and not sell. That last part is the app's own rule, asked with a made-up tap that is written nowhere, because nothing is on sale on staging.
3. The live rules come back, the red result goes, and the timer must find a green result again. Then today's own result is put back as it was.

While it runs, halibut trips on staging can't be answered, so run it when nobody tests. Was its machine lost before it could clean up? Run the job again: it first takes away what the last one left.

## Deleting it all

In the test account's dashboard, by the person who owns it:

1. **Workers & Pages**, `skippercast-staging`, **Settings**, **Delete**. The address and the timer go with it.
2. **Queues**: delete `skippercast-trip-checks-staging` and `skippercast-trip-checks-dlq-staging`.
3. **D1**: delete `skippercast-staging-2` and `skippercast-staging`. Only here, when all of staging goes.
4. **R2**: empty `skippercast-feeds-staging` and `skippercast-private-staging`, then delete them.
5. To stop it coming back, delete the branch: `git push origin --delete staging`. The owner can also remove the six `BP_TEST_` secrets.

The live site doesn't change: it has no part in any of this.
