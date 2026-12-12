-- devices registered before watchOS support are iOS devices
ALTER TABLE devices ADD COLUMN device_type TEXT NOT NULL DEFAULT 'ios';
