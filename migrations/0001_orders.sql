-- Orders created through the epusdt gateway. Token amounts are stored as the exact
-- strings the gateway returned, so the paid callback can be matched exactly.
CREATE TABLE orders (
  order_id        TEXT PRIMARY KEY,                 -- ours, sent to the gateway
  trade_id        TEXT NOT NULL UNIQUE,             -- the gateway's
  amount          TEXT NOT NULL,                    -- price in USD
  token           TEXT NOT NULL,                    -- usdt | usdc
  network         TEXT NOT NULL,                    -- gateway network id, e.g. base
  actual_amount   TEXT NOT NULL,                    -- exact token amount to send
  receive_address TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',  -- pending | paid
  tx_hash         TEXT,
  created_at      INTEGER NOT NULL,                 -- ms since epoch
  paid_at         INTEGER
);
