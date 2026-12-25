# A copy, not ours to change

`billing.ts`, `records.ts`, `restore.ts`, `stripe.ts` and `turns.ts` here, `tests/helpers/fake-stripe.ts`, `drizzle/0033_billing.sql`
and `drizzle/0037_billing_turn.sql` are copied byte for byte from a private repository of the same owner, where the module is built, tested and reviewed. It was
written to be copied into a public one.

- Repository and folder: `business-2027`, `shared/billing/`
- Commit: `21d1751948c55592fbf2119cbbc2ae5e31b0ced3`

Don't patch the copy. A fault is mended in the original, and then all eight files are copied again with the new commit and
the new checksums. `tests/test_billing_copy.mjs` fails when a file differs from its line here.

One thing is added here: the lines `--> statement-breakpoint` in the migration. Our tools run a migration statement by
statement and split it there. The checksum is the one of the file without these lines, and the test takes them out first.

```
a90874079a9ec0d8177f5a4cb37ca7348216df2c5a4e706ab3b6590de69780ff  server/billing/billing.ts
d32d6a1a8c244a1b89038497012caad9aad57d67b649a4955f9df165e75140d3  server/billing/records.ts
7130529de4fa95074e9cf14d57dd63a2e60aab77e5f57777a5a59d78bdc5c8c3  server/billing/restore.ts
ccaf685e004a15edfc9258f7a214f174d95ea64b62426ff64a99c7f15f73ea91  server/billing/stripe.ts
45e152e3e71d060b1f2079c1f2c8c558edafa7505ef46480101fbca0390d8221  server/billing/turns.ts
1aebd60fb62c96ca906b819b231c1e5d1cdb46a62e5dab2e65779bcdebd9b850  tests/helpers/fake-stripe.ts
21baa827ddc86c6afce84d5ce57ad7e164e0b2f2a2fcf81d3397c416d997f17a  drizzle/0033_billing.sql
b7d7a1fccb64235c27e0c6ea55bda31cbe4bf112aab4b44da03a53602e9526fe  drizzle/0037_billing_turn.sql
```

What SkipperCast does with it is in `server/plans.ts`. Without the setting
`STRIPE_LIVE` the module takes only a test-mode key, and with it only a live one.
