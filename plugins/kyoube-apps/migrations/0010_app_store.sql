-- The Apps page as a store (docs/apps.md): an app's category, and how often it was opened.
-- The category lives on the app row, not in a version: changing it needs no publish. Null is none.
ALTER TABLE kyoube_meta.apps ADD COLUMN IF NOT EXISTS category text;

-- Who opened which app in the current hour, so an open counts once per person, per app, per hour.
-- Marks from before the current hour are deleted at the next open of any app, so this table never
-- holds a log of who opened what.
CREATE TABLE IF NOT EXISTS kyoube_meta.app_open_marks (
  app_id      uuid NOT NULL REFERENCES kyoube_meta.apps(id) ON DELETE CASCADE,
  user_id     text NOT NULL,
  opened_hour timestamptz NOT NULL,
  PRIMARY KEY (app_id, user_id, opened_hour)
);

-- Opens per app per UTC day, with no person in them. The list sums the last 30 days.
CREATE TABLE IF NOT EXISTS kyoube_meta.app_open_days (
  app_id uuid NOT NULL REFERENCES kyoube_meta.apps(id) ON DELETE CASCADE,
  day    date NOT NULL,
  opens  integer NOT NULL,
  PRIMARY KEY (app_id, day)
);
