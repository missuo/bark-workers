CREATE TABLE IF NOT EXISTS devices (
  device_key TEXT PRIMARY KEY,
  device_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_devices_updated_at ON devices (updated_at);
