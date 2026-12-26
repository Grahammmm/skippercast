# Runbook: move fleet AIS from aisstream to Open Waters

**When:** aisstream shuts down on December 31, 2026. The listener pauses its aisstream feed at `2026-12-31T00:00:00Z`, which is **4 pm Pacific on December 30**. A comparison needs both feeds, so it must finish before then.
**Owner:** the repository owner, for every step marked **Graham**. An agent can do the rest with a shell on the box, without `sudo`.
**Related:** [the listener is down](fleet-ais-down.md), [issue #4112](https://github.com/Grahammmm/skippercast/issues/4112), [Open Waters API](https://openwaters.io/api/ais/).

AIS data stays internal only. Print counts, never an MMSI, a position or a vessel name.

## Not ready yet

The side-by-side run (steps 1 to 5) needs gap 1 closed. The switch (step 6) needs all four closed. Gaps 1 to 3 are closed in code; gap 4 is Graham's decision.

| # | Gap | Where |
| --- | --- | --- |
| 1 | **Closed.** The installer stores `OPENWATERS_TOKEN` next to the aisstream key and keeps it across redeploys and rollbacks. It still needs an aisstream key, and reuses the stored one. | `scripts/fleet/install_listener.sh` (`listener_env`) |
| 2 | **Closed by #4724.** The processor and the Worker read the Open Waters store (`ais/open-waters/`). | `src/skippercast/fleet/ais/process.py`, `server/fleet/activity.ts`, `map.ts`, `watch.ts` |
| 3 | **Closed by #4724.** Names, call signs and vessel types are kept, so new vessels can still be matched to boats. | `src/skippercast/fleet/ais/sources/open_waters.py` |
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

1. Check that the current listener is healthy: `jq '{connected, last_message_at, messages_per_min}' ~/.local/share/skippercast/fleet/CA/ais/heartbeat.json`.
2. Write down the deployed revision for rollback, before anything is installed: `readlink ~/.local/share/skippercast/app/current`.
3. **Graham:** create a personal token at <https://openwaters.io/ais/token/>. Wait for any older installer or rollback to finish before the first install: older scripts do not take the new shared lock. Then, in the runner user's shell (step 4 says why), from a checkout of `main`, run the block below and paste the token at the prompt. Never paste it in an issue, a PR or a log. This also deploys that checkout to the listener and restarts it; aisstream stays the only feed until step 2. Use the updated installer for later deploys and rollbacks so both take the lock and keep the stored token.

   ```bash
   export XDG_RUNTIME_DIR="/run/user/$(id -u)"
   read -rs -p 'Open Waters token: ' OPENWATERS_TOKEN; echo; export OPENWATERS_TOKEN
   bash scripts/fleet/install_listener.sh --region CA; unset OPENWATERS_TOKEN
   ```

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

The hourly health check looks at the feed that trips come from: the region's `source`. If the listener's file does not name that feed, for example because the listener was not restarted after a config change, the check reports no messages rather than another feed's. A manual `process --source` run does not change this. While that is aisstream it cannot see a silent Open Waters feed, so repeat this check each day of the run. If the run is still side by side when aisstream ends, the check opens an issue after two hours: trips have stopped, even though Open Waters is live.

| `last_error` | Likely cause |
| --- | --- |
| `open-waters: not configured` | The token is not in the listener's environment |
| `HandshakeError 401` | The token is wrong, expired or revoked |
| `HandshakeError 429` | Too many connects, or a third stream on the token |
| `ProtocolError` or `ConnectionClosed 1008` | The server refused the token, the box or the number of streams, or we read too slowly |
| `no message for 120 s` | No decoded record arrived before the deadline, which also covers connecting and subscribing. This alone does not identify the failing source or step. |

## 4. Test the alert: stop the feeds for two hours

After the switch this alert is all that reports a dead feed, so prove it first. Do this **before** the 24 hours that decide step 5: the stop is a hole in the data, and nothing heard during it can be recovered. Allow four hours.

**Graham** runs the two listener commands, and stays reachable until the listener is back. They need a shell that already belongs to the data runner's user, because the listener is a unit of that user's own systemd manager; any other user's `systemctl --user` does not reach it. An agent must not use `sudo` or switch user to get there. It can do steps 1, 3 and 5.

1. Check that no `fleet-ais-stale` issue is open, and that both feeds have been connected for at least an hour (step 3).
2. **Graham**, in the runner user's shell: stop the listener, which stops both feeds. Write down the time it prints. If it prints `NOT STOPPED`, there is no test yet: this is not the listener's user, or the stop failed.

   ```bash
   export XDG_RUNTIME_DIR="/run/user/$(id -u)"; UNIT=skippercast-fleet-ais@CA
   if systemctl --user is-active --quiet "$UNIT" && systemctl --user stop "$UNIT" && ! systemctl --user is-active --quiet "$UNIT"
   then echo "ALERT_STOPPED=$(date +%s)000"; else echo "NOT STOPPED" >&2; false; fi
   ```

3. Wait for the hourly *Fleet AIS health* workflow to open a `fleet-ais-stale` issue. It must report `last_message` as stale. That takes over two hours without a message, plus up to an hour for the next run, and GitHub can start a run late.
4. **Graham**, in the same shell: start the listener again, then repeat step 3.

   ```bash
   export XDG_RUNTIME_DIR="/run/user/$(id -u)"; UNIT=skippercast-fleet-ais@CA
   if systemctl --user start "$UNIT" && systemctl --user is-active --quiet "$UNIT"
   then echo "STARTED"; else echo "NOT STARTED" >&2; false; fi
   ```

5. From any machine signed in to GitHub, read when the issue opened, and check that the workflow closes it on a later run:

   ```bash
   gh issue list --repo Grahammmm/skippercast --label fleet-ais-stale --state all --limit 1 --json createdAt --jq '.[0].createdAt | fromdate | "ALERT_SEEN=\(.)000"'
   ```

If no issue has opened four hours after the stop, start the listener again (4). The test failed: fix the alert and repeat it. Do not switch.

## 5. Decide: go or no-go

**Graham** runs it in the same runner user's shell as step 4, because the store is private to that user (mode 0700). It covers the last full 24 hours or more, and must finish before 4 pm Pacific on December 30. Put in the two times from step 4:

```bash
APP="$HOME/.local/share/skippercast/app/current"; VAR="$HOME/.local/share/skippercast/fleet"
ALERT_STOPPED=   # from step 4
ALERT_SEEN=      # from step 4
END=$(( ($(date +%s) - 600) / 3600 * 3600000 )); START=$(( END - 24 * 3600000 ))
PYTHONPATH="$APP/src" "$APP/.venv/bin/python" -m skippercast.fleet.ais compare-sources --region CA --var "$VAR" \
  --start-ms "$START" --end-ms "$END" --go-no-go --alert-stopped-ms "$ALERT_STOPPED" --alert-seen-ms "$ALERT_SEEN"
```

Keep `--var`. A login shell does not have the listener's environment, and without it the command looks inside the checkout. If the listener was installed with another `SKIPPERCAST_FLEET_VAR`, use that path. `no AIS store at ...` means the path is wrong.

The window ends on the last full hour that closed at least 10 minutes ago. Open Waters runs about 1.5 minutes behind and the listener writes in batches, so the newest minutes may not be stored yet. The command only reads; the listener can keep running.

It counts the vessels aisstream heard that Open Waters also heard on its own. Positions Open Waters relays from aisstream or AISHub do not count. aisstream shuts down, and AISHub no longer allows its positions to be passed on: Open Waters [loses both on January 1, 2027](https://openwaters.io/updates/ais-coverage-is-changing/). A report heard by several receivers carries the source that delivered it first, so the share can be slightly low.

**`GO`** needs all of these:

| Check | Mark | Set by |
| --- | --- | --- |
| Watched fleet boats aisstream heard that Open Waters also heard | at least 90%, over at least 24 hours | AGE-5531 |
| The same for all vessels, harbour traffic included | at least 90% | AGE-5531 |
| The feed-stop test: the alert opened 2 to 4 hours after the stop, and the stores show the stop | shown | AGE-5531 (two hours); the 4 is a proposal |
| The same shares at every port where aisstream heard three or more | at least 50% | proposal (`--min-port-share`) |
| Each feed heard, by whole hour | in 90% of the hours and in the last one, never missing for more than 2 hours in a row | proposal |
| Sample | at least 20 vessels, 10 of them fleet boats; the window ended less than 2 hours ago | proposal |

One vessel does not make a feed "heard". Open Waters needs half of the vessels aisstream heard in that hour. aisstream needs three vessels, and a quarter of what Open Waters heard.

- **`NO-GO`:** the reasons name what falls short. Look at the fleet boats, Morro Bay and Port San Luis first.
- **`INSUFFICIENT`:** the window cannot decide, or the feed-stop test is not shown. The reasons say which. Fix that or run longer. It is never permission to switch.

A quiet region such as Oregon may hear fewer than three vessels an hour overnight, which gives `INSUFFICIENT`. Do not work around it; **Graham** decides what to do there.

**Graham:** confirm or change the marks that are proposals. Post the counts on issue #4112. On a `NO-GO`, leave the listener to pause as planned. MarineCadastre can fill the history later, and a local receiver ([setup](fleet-ais-receiver.md)) closes a gap at one harbour.

## 6. Switch

Only with a `GO` from step 5 and gaps 1 to 4 closed.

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
