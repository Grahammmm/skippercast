# A copy, not ours to change

`billing.ts`, `records.ts`, `restore.ts` and `stripe.ts` here, `tests/helpers/fake-stripe.ts` and `drizzle/0033_billing.sql`
are copied byte for byte from a private repository of the same owner, where the module is built, tested and reviewed. It was
written to be copied into a public one.

- Repository and folder: `business-2027`, `shared/billing/`
- Commit: `472275d98819660a0461f695ab65a2a55db198a1`

Don't patch the copy. A fault is mended in the original, and then all six files are copied again with the new commit and
the new checksums. `tests/test_billing_copy.mjs` fails when a file differs from its line here.

One thing is added here: the lines `--> statement-breakpoint` in the migration. Our tools run a migration statement by
statement and split it there. The checksum is the one of the file without these lines, and the test takes them out first.

```
c5aaf1a7b134538a82cbf1eecd0568606da5157998d031bee92d250ed23dd437  server/billing/billing.ts
8ecc4907f9a5e278f29787b5d42d3a913149466b6f8726c9641047d1f96cd26b  server/billing/records.ts
afdedb61278cf82b63a91497edb1885abb087b480f06f15e4f73013f926a3bc1  server/billing/restore.ts
2cdd4a1c4a8b9afb0f84d4ce3910b3874750c9cbb554156801ca6a54228dead1  server/billing/stripe.ts
7b70152ed07d850d5750c9fbcfefb7e4c3c2d3d47af4d868c30b346f492fe540  tests/helpers/fake-stripe.ts
21baa827ddc86c6afce84d5ce57ad7e164e0b2f2a2fcf81d3397c416d997f17a  drizzle/0033_billing.sql
```

What SkipperCast does with it is in `server/plans.ts`. The module takes only a test-mode key: it refuses any other.
