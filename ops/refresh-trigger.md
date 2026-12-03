# Quote refresh trigger

requested_at: 2026-12-03T09:34:49.632+08:00
reason: Final pre-send refresh for the fully assembled and mechanically validated 2026-12-03 09:30 early report. After this commit, only quote/time/age, holding fee-after P&L substitution and minimal validation will occur before immediate Gmail send. Require all eight original trade times or formal bid/ask snapshot times to be current-date and age 0..240 seconds at send start, preserving at least 60 seconds before the 300-second validity limit.
