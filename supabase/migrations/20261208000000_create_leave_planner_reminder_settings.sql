-- Schedule configuration for automated Leave Planner monthly reminder webhook
CREATE TABLE IF NOT EXISTS leave_planner_reminder_settings (
  id TEXT PRIMARY KEY DEFAULT 'default',
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  days_of_month INT[] NOT NULL DEFAULT '{1,15}',
  send_time TEXT NOT NULL DEFAULT '08:00',
  last_sent_at TIMESTAMPTZ,
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO leave_planner_reminder_settings (id, is_enabled, days_of_month, send_time)
VALUES ('default', TRUE, '{1,15}', '08:00')
ON CONFLICT (id) DO NOTHING;

ALTER TABLE leave_planner_reminder_settings ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'leave_planner_reminder_settings' AND policyname = 'Allow authenticated read leave_planner_reminder_settings'
  ) THEN
    CREATE POLICY "Allow authenticated read leave_planner_reminder_settings"
      ON leave_planner_reminder_settings FOR SELECT
      TO authenticated USING (true);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies WHERE tablename = 'leave_planner_reminder_settings' AND policyname = 'Allow admin write leave_planner_reminder_settings'
  ) THEN
    CREATE POLICY "Allow admin write leave_planner_reminder_settings"
      ON leave_planner_reminder_settings FOR ALL
      TO authenticated
      USING (EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND lower(role) = 'admin'))
      WITH CHECK (EXISTS (SELECT 1 FROM profiles WHERE id = auth.uid() AND lower(role) = 'admin'));
  END IF;
END $$;
