# A copy, not ours to change

`billing.ts`, `records.ts`, `restore.ts`, `stripe.ts` and `turns.ts` here, `tests/helpers/fake-stripe.ts`, `drizzle/0033_billing.sql`
and `drizzle/0037_billing_turn.sql` are copied byte for byte from a private repository of the same owner, where the module is built, tested and reviewed. It was
written to be copied into a public one.

- Repository and folder: `business-2027`, `shared/billing/`
- Commit: `0ae6a60532cb57ff9b9582c202db86c8c69041d7`

Don't patch the copy. A fault is mended in the original, and then all eight files are copied again with the new commit and
the new checksums. `tests/test_billing_copy.mjs` fails when a file differs from its line here.

One thing is added here: the lines `--> statement-breakpoint` in the migration. Our tools run a migration statement by
statement and split it there. The checksum is the one of the file without these lines, and the test takes them out first.

```
e7bab3b868448f6188903200c298e141bb6462564e242f8f18431142563a2008  server/billing/billing.ts
1fc5b907a37483051ca90f066bb49ec650cd1f81aef8ab6f600e566301df2d65  server/billing/records.ts
09bc3461957fb1166b5de1c8332db5d2b4c556a082b2c9a337f2eaa59ebd71e8  server/billing/restore.ts
11a1e6f04ea447128e5b2678ce378a2792442dae1220d1f6a63e5b25cfa8dcf3  server/billing/stripe.ts
1b0f86dba796f36342086c5531937b8807e8c6ec00a9a89c851e4c77433ef286  server/billing/turns.ts
7411b61f927be225affe569d0085196a9e0c0af115c09f987699a393942db01e  tests/helpers/fake-stripe.ts
21baa827ddc86c6afce84d5ce57ad7e164e0b2f2a2fcf81d3397c416d997f17a  drizzle/0033_billing.sql
b7d7a1fccb64235c27e0c6ea55bda31cbe4bf112aab4b44da03a53602e9526fe  drizzle/0037_billing_turn.sql
```

What SkipperCast does with it is in `server/plans.ts`. Without the setting
`STRIPE_LIVE` the module takes only a test-mode key, and with it only a live one.
