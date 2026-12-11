# TWSE Live Relay

Free relay for eight tracked Taiwan stocks. It fetches TWSE MIS (`mis.twse.com.tw`) directly, then uses the public `taux-io/twse-mcp` remote MCP for unresolved symbols, and writes normalized JSON into `quotes/latest.json`.

Tracked codes:
- TSE: 3037, 8046, 3189, 1802, 1303, 2408
- OTC: 8358, 6147

Safety rules:
- Quote date must equal the current Taiwan trading date.
- A trade price is actionable only when `last_trade_age_seconds <= 300`.
- If no fresh trade price is available but bid/ask are fresh (`snapshot_age_seconds <= 300`), the relay marks the row `analysis_mode=bid_ask_only`.
- Bid/ask are never substituted or labeled as the last trade price.
- If neither a fresh trade nor fresh bid/ask is available, the row is `analysis_mode=unusable`.
- If the source fails, `quotes/status.json` records the failure; no fabricated quote is created.

GitHub Actions runs shortly before and after the 09:30 and 13:00 report windows (Asia/Taipei). Scheduled Actions can be delayed, so the consumer must still enforce the 5-minute freshness rule.

## Local development and reliability

Use Node.js 22 (matching CI). There are no npm dependencies. Run the deterministic
regression tests with `node --test tests/*.test.mjs`. Tests use synthetic responses;
they do not access the exchange or write production quote files.

Run `node scripts/fetch-quotes.mjs` to refresh live JSON. Direct MIS requests retry
only unresolved stocks up to three times with exponential backoff and jitter.
The MCP fallback retries each remaining symbol twice, with at most four concurrent
requests. All requests have timeouts. Freshness is recalculated after fetching,
just before writing the files; future timestamps and nonpositive prices are rejected.
JSON files are replaced atomically, individually. Read status and snapshot timestamps
together if consuming both files: they are not a single atomic transaction.

`quotes/status.json` now reports `state`:

- `ok`: all eight stocks have usable data; `success=true`.
- `partial` or `unavailable`: missing, stale or invalid stocks; `success=false`, exit 1.
  `latest.json` is replaced even on total failure (`complete=false`, empty quotes),
  so an earlier complete snapshot cannot masquerade as the latest successful run.
  `missing_codes` includes every stock with no publishable row.
- `skipped_outside_session`: weekday time outside 09:00–13:35 Asia/Taipei or a
  weekend; `success=null`, exit 0, no network requests. Historical `latest.json`
  is retained. This is not a successful live quote. Exchange holidays are not
  guessed: a weekday closure can still report unavailable data.

Consumers must recalculate freshness from each row's exchange `date` and
`last_trade_time`/`snapshot_time` at the time of use. Stored age fields and
`complete=true` describe generation time only. Do not interpret a skipped run,
a historical snapshot, or a fresh HTTP response as proof of a fresh trade.

Scheduled live fetches stop at 13:32. New runs cancel older queued/running fetches,
and publication checks request timestamps to prevent older runs from overwriting
newer results. GitHub Actions schedules remain best-effort; they cannot guarantee
an exact reporting minute or continuous five-minute availability. This relay still
depends on public MIS and its MCP proxy (which shares the underlying exchange source).

For proxy-based cloud environments, activate `NODE_USE_ENV_PROXY=1` with a recent
Node.js 22 release, keep the inherited proxy and CA settings, and allow HTTPS to
`mis.twse.com.tw` and `twse-mcp.taux.io`. A proxy policy denial needs an environment
setting change; retries cannot resolve it.

## Independent live backup (2026-11-05)

When MIS and its MCP proxy cannot validate a symbol, query Yahoo Finance's chart feed for that symbol only. Accept a trade only after exact symbol, exchange, TWD currency, Asia/Taipei timezone, current Taiwan date, positive price and original regularMarketTime age 0–300 seconds are verified. Never use HTTP fetch time as trade time. No bid/ask is inferred; the source is explicitly secondary. Missing or stale backup data keeps the symbol unusable and the run incomplete. Publication still recalculates all ages. Regression tests cover invalid identity/time and isolated fallback recovery.

## Cnyes recovery (2026-11-06)

The MIS proxy shares MIS's upstream, and Yahoo's Taiwan feed was observed about
20 minutes behind. After MIS and MCP, try the Cnyes Taiwan stock quote API before
Yahoo, only for unresolved symbols. Exact `TWS:<code>:STOCK`, duplicate symbol,
stock code and common-stock type must match. `TWS` covers both TSE and TPEx here;
the tracked symbol configuration supplies the exchange. Cnyes' own web client
maps field `200007` to `TRADE_TIME`, `6` to price, `12/13` to high/low and `200013`
to volume in lots. Original trade time must be today and 0–300 seconds old at
publication. HTTP fetch time never substitutes for trade time. No bid/ask, opening
price or previous close is inferred from the column-G response. Each accepted row
contains a source URL. A delayed or malformed Cnyes response still falls through
to Yahoo and otherwise remains missing; no guarantee of continuous availability.

## Send buffer and audit (2026-12-11)

The 300-second validity limit is unchanged. Seek fresher candidates until each
selected original timestamp meets the 240-second send target; retry only the
unresolved or insufficient-buffer symbols. A send-ready official one-sided
book can be selected instead of a trade that lacks the send buffer. Never
value a holding using a quote marked bid_ask_only. Do not overwrite valid
candidates with worse ones, including after failed independent backup attempts.
At publication, select among candidates again using actual age.

`send_ready_at_publication`, `send_ready_codes`, and
`insufficient_send_buffer_codes` distinguish the send target from `complete`.
Consumers must still recompute real ages (0–240 seconds before calling send,
0–300 seconds at actual delivery). The stored flag is not perpetual.
`source_observations` in status retains per-symbol attempted-provider times,
validation outcomes and errors. `historical_last_verified` in latest is an
explicitly separate historical audit map; it must never be read as live quotes.
Carry-forward from the previous snapshot is restricted to the same provider.
