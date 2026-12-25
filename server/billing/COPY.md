# A copy, not ours to change

`billing.ts`, `records.ts`, `restore.ts`, `stripe.ts` and `turns.ts` here, `tests/helpers/fake-stripe.ts`, `drizzle/0033_billing.sql`
and `drizzle/0037_billing_turn.sql` are copied byte for byte from a private repository of the same owner, where the module is built, tested and reviewed. It was
written to be copied into a public one.

- Repository and folder: `business-2027`, `shared/billing/`
- Commit: `f95bfc093886785d513f1367e07c9b4311324b4b`

Don't patch the copy. A fault is mended in the original, and then all eight files are copied again with the new commit and
the new checksums. `tests/test_billing_copy.mjs` fails when a file differs from its line here.

One thing is added here: the lines `--> statement-breakpoint` in the migration. Our tools run a migration statement by
statement and split it there. The checksum is the one of the file without these lines, and the test takes them out first.

```
af1f33fd9597a13f3d7a2bb7222c68ec41bd90b0fdfc97875e9e0f24324706bb  server/billing/billing.ts
1fc5b907a37483051ca90f066bb49ec650cd1f81aef8ab6f600e566301df2d65  server/billing/records.ts
7130529de4fa95074e9cf14d57dd63a2e60aab77e5f57777a5a59d78bdc5c8c3  server/billing/restore.ts
ccaf685e004a15edfc9258f7a214f174d95ea64b62426ff64a99c7f15f73ea91  server/billing/stripe.ts
45e152e3e71d060b1f2079c1f2c8c558edafa7505ef46480101fbca0390d8221  server/billing/turns.ts
9b8a610c5a2259ad92c7629a6a5cdaf61d28fc7f2060fafebeed66743b50f051  tests/helpers/fake-stripe.ts
21baa827ddc86c6afce84d5ce57ad7e164e0b2f2a2fcf81d3397c416d997f17a  drizzle/0033_billing.sql
b7d7a1fccb64235c27e0c6ea55bda31cbe4bf112aab4b44da03a53602e9526fe  drizzle/0037_billing_turn.sql
```

What SkipperCast does with it is in `server/plans.ts`. Without the setting
`STRIPE_LIVE` the module takes only a test-mode key, and with it only a live one.
