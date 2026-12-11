CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  fired_at TEXT NOT NULL,
  symbol TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  message TEXT NOT NULL,
  UNIQUE(fired_at, symbol, timeframe, message)
);
CREATE INDEX IF NOT EXISTS alerts_received ON alerts(received_at);
