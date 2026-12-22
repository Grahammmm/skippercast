# Runbook: move fleet AIS from aisstream to Open Waters

**When:** aisstream shuts down on December 31, 2026. The listener pauses its aisstream feed at `2026-12-31T00:00:00Z`, which is **4 pm Pacific on December 30**. A comparison needs both feeds, so it must finish before then.
**Owner:** the repository owner, for every step marked **Graham**. An agent can do the rest with a shell on the box.
**Related:** [the listener is down](fleet-ais-down.md), [issue #4112](https://github.com/Grahammmm/skippercast/issues/4112), [Open Waters API](https://openwaters.io/api/ais/).

AIS data stays internal only. Print counts, never an MMSI, a position or a vessel name.

## Not ready yet

The side-by-side run (steps 1 to 4) needs gap 1 closed. The switch (step 5) needs all four closed.

| # | Gap | Where |
| --- | --- | --- |
| 1 | The installer writes only the aisstream key. It rewrites `fleet-ais.env`, so an Open Waters token added by hand is lost at the next install. It also refuses to install without an aisstream key. | `scripts/fleet/install_listener.sh` (`listener_env`) |
| 2 | The processor cannot read Open Waters. Its rows go to a separate store (`ais/open-waters/`), and the processor knows only `aisstream` and `marinecadastre`. After a switch, trips and activity would stop with no error. The Worker's own source lists leave it out too. | `src/skippercast/fleet/ais/process.py` (`STORES`, `SOURCE_RIGHTS`, `SOURCE_PRECEDENCE`), `server/fleet/activity.ts`, `map.ts`, `watch.ts` |
| 3 | The adapter keeps positions only. Names, call signs and vessel types (`ShipStaticData`, `StaticDataReport`) are dropped, so matching a new vessel to a boat would have nothing to go on. | `src/skippercast/fleet/ais/sources/open_waters.py` |
| 4 | The free token is for non-commercial use. Paid use needs a paid plan, or a receiver that qualifies as a contributor. | **Graham** decides |

## Provider limits

Read from the provider's documentation on December 22, 2026. The `welcome` frame states the limits of the token in use.

| Limit on a personal token | Our use |
| --- | --- |
| 2 streams at once | One per region. CA and OR together use both, so nothing else may use the token. |
| 400 square degrees | CA is about 175 and OR about 8. |
| 50 messages a second per stream; the rest are thinned | Check `messages_per_min` in step 3. Near 3,000 means thinning. |
| 20 connects a minute | The listener's backoff stays under this. |

## 1. Prepare

1. **Graham:** create a personal token at <https://openwaters.io/ais/token/> and give it to the installer the way gap 1's fix describes. Never paste it in an issue, a PR or a log.
2. Check that the current listener is healthy: `jq '{connected, last_message_at, messages_per_min}' ~/.local/share/skippercast/fleet/CA/ais/heartbeat.json`.
3. Write down the deployed revision for rollback: `readlink ~/.local/share/skippercast/app/current`.

## 2. Turn on the side-by-side run

1. In a PR, change the `ais` block of `regions/CA/fleet.json`. Leave `source` as it is:

   ```json
   "source": "aisstream",
   "sources": ["aisstream", "open-waters"],
   "open_waters": {"url": "wss://ais.openwaters.io/v1/stream", "token_env": "OPENWATERS_TOKEN"}
   ```

2. **Graham:** approve and merge the PR, then dispatch the private listener workflow. This is the first real connection to Open Waters.

## 3. Check both feeds after five minutes

```bash
jq '.last_error, .messages_per_min, .sources' ~/.local/share/skippercast/fleet/CA/ais/heartbeat.json
```

- `sources["open-waters"].connected` is `true`, and its `messages` count rises between heartbeats.
- `sources.aisstream` is still connected. If it is not, roll back (below): the old feed comes first until the switch.

The hourly health check looks at the newest message from **either** feed. While aisstream is live it cannot see a silent Open Waters feed, so repeat this check each day of the run.

| `last_error` | Likely cause |
| --- | --- |
| `open-waters: not configured` | The token is not in the listener's environment |
| `HandshakeError 401` | The token is wrong, expired or revoked |
| `HandshakeError 429` | Too many connects, or a third stream on the token |
| `ProtocolError` or `ConnectionClosed 1008` | The server refused the token, the box or the number of streams, or we read too slowly |
| `no message for 120 s` | The stream is open but nothing is heard |

## 4. Decide: go or no-go

Run it over the last full 24 hours or more, before 4 pm Pacific on December 30:

```bash
END=$(( $(date +%s) / 3600 * 3600000 )); START=$(( END - 24 * 3600000 ))
python -m skippercast.fleet.ais compare-sources --region CA --start-ms $START --end-ms $END --go-no-go
```

It counts the vessels aisstream heard that Open Waters also heard on its own. Positions Open Waters relays from aisstream do not count, because they stop when aisstream does.

- **`GO`:** at least 80% of the vessels overall, and at least 50% at every port where aisstream heard three or more.
- **`NO-GO`:** the reasons name each port that falls short. Look at Morro Bay and Port San Luis first.
- **`INSUFFICIENT`:** too short, too few vessels, or aisstream itself was missing. Run it longer.

**Graham:** confirm or change the 80% and 50%. They are proposals, set with `--min-share` and `--min-port-share`. Post the counts on issue #4112. On a `NO-GO`, leave the listener to pause as planned. MarineCadastre can fill the history later, and a local receiver ([setup](fleet-ais-receiver.md)) closes a gap at one harbour.

## 5. Switch

Only with a `GO` and gaps 1 to 4 closed.

1. **Graham:** approve a PR that makes Open Waters the only live feed: `"source": "open-waters"` and `"sources": ["open-waters"]`, with the `open_waters` block kept.
2. Dispatch the private listener workflow and repeat step 3. With one feed there is no `sources` block, so read `source`, `connected` and `last_message_at`.
3. After the next processor run, check that it reported positions for the current hour.
4. Leave `aisstream-paused.json` and the old day files alone. Keep the aisstream key until a week has passed without a rollback.

## Roll back

| When | Do this |
| --- | --- |
| During the side-by-side run | `install_listener.sh --region CA --rollback` returns to the revision from step 1. aisstream carries on, and the Open Waters files stay on disk unread. |
| After the switch, while aisstream still works | The same command. |
| After aisstream has shut down | There is no old live feed to return to. The rolled-back listener shows a planned pause and records nothing. Fix Open Waters instead. |

`--rollback` goes back one revision. If something else was deployed in between, name the revision from step 1: `--rollback <sha>`.
