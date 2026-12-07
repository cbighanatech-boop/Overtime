-- Add employee_email and rep_email columns to leave_requests
ALTER TABLE leave_requests
ADD COLUMN IF NOT EXISTS employee_email TEXT,
ADD COLUMN IF NOT EXISTS rep_email TEXT;
