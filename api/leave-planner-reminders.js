// Vercel Serverless / Cron Function: /api/leave-planner-reminders
// Runs on scheduled dates (1st & 15th of every month) or on demand.
// Identifies employees scheduled for leave in the target month from `leave_plans`
// and sends each employee's bundle sequentially to the Make.com webhook.

import { createClient } from '@supabase/supabase-js'

const MAKE_LEAVE_PLANNER_WEBHOOK_URL = 'https://hook.eu2.make.com/34f9nctbk566tanj9i6yai7czwae9qir'

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
]

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')

  if (req.method === 'OPTIONS') {
    return res.status(200).end()
  }

  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL
  const supabaseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY

  if (!supabaseUrl || !supabaseKey) {
    return res.status(500).json({
      success: false,
      error: 'Missing Supabase environment variables (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY).'
    })
  }

  try {
    const now = new Date()
    const targetYear = Number(req.query?.year || req.body?.year || now.getUTCFullYear())
    const targetMonth = Number(req.query?.month || req.body?.month || now.getUTCMonth() + 1)
    const forceRun = req.query?.force === '1' || req.body?.force === true

    if (targetMonth < 1 || targetMonth > 12) {
      return res.status(400).json({ success: false, error: 'Month must be between 1 and 12.' })
    }

    const supabase = createClient(supabaseUrl, supabaseKey)

    // Check Admin-configured schedule unless forceRun is requested
    if (!forceRun) {
      const { data: settings } = await supabase
        .from('leave_planner_reminder_settings')
        .select('*')
        .eq('id', 'default')
        .maybeSingle()

      if (settings) {
        if (!settings.is_enabled) {
          return res.status(200).json({ success: true, skipped: true, reason: 'Schedule is disabled by Admin.' })
        }

        const todayDay = now.getUTCDate()
        const configuredDays = Array.isArray(settings.days_of_month) ? settings.days_of_month : [1, 15]
        if (!configuredDays.includes(todayDay)) {
          return res.status(200).json({
            success: true,
            skipped: true,
            reason: `Today (day ${todayDay}) is not in configured days [${configuredDays.join(', ')}].`
          })
        }

        const [cfgHourStr] = String(settings.send_time || '08:00').split(':')
        const cfgHour = parseInt(cfgHourStr, 10)
        const currentHour = now.getUTCHours()
        if (!Number.isNaN(cfgHour) && cfgHour !== currentHour) {
          return res.status(200).json({
            success: true,
            skipped: true,
            reason: `Current UTC hour (${currentHour}) does not match configured hour (${cfgHour}).`
          })
        }

        const todayDateStr = now.toISOString().slice(0, 10)
        const lastSentDateStr = settings.last_sent_at ? new Date(settings.last_sent_at).toISOString().slice(0, 10) : null
        if (lastSentDateStr === todayDateStr) {
          return res.status(200).json({
            success: true,
            skipped: true,
            reason: `Already dispatched today (${todayDateStr}).`
          })
        }
      }
    }

    const [{ data: plans, error: planErr }, { data: profiles, error: profErr }, { data: departments }] =
      await Promise.all([
        supabase.from('leave_plans').select('*').eq('year', targetYear),
        supabase
          .from('profiles')
          .select('id, staff_id, full_name, email, role, department_id, is_active')
          .eq('is_active', true),
        supabase.from('departments').select('id, name')
      ])

    if (planErr) throw planErr
    if (profErr) throw profErr

    const deptMap = new Map((departments || []).map(d => [d.id, d.name]))
    const profileByStaffId = new Map()
    const profileByName = new Map()
    const repsByDept = new Map()

    for (const p of profiles || []) {
      if (p.staff_id) profileByStaffId.set(p.staff_id, p)
      if (p.full_name) profileByName.set(p.full_name.trim().toLowerCase(), p)

      if ((p.role || '').toLowerCase() === 'rep' && p.department_id && p.email) {
        const list = repsByDept.get(p.department_id) || []
        list.push(p.email)
        repsByDept.set(p.department_id, list)
      }
    }

    const monthStr = String(targetMonth)
    const scheduledPlans = (plans || []).filter(plan => {
      const alloc = plan.month_allocations || {}
      const days = Number(alloc[monthStr] ?? alloc[targetMonth] ?? 0)
      return days > 0
    })

    const results = []
    for (const plan of scheduledPlans) {
      const empProfile =
        profileByStaffId.get(plan.employee_id) ||
        profileByName.get((plan.employee_name || '').trim().toLowerCase())

      const deptId = plan.department_id || empProfile?.department_id || null
      const departmentName = (deptId && deptMap.get(deptId)) || ''
      const repEmail = (deptId && repsByDept.get(deptId)?.join(', ')) || ''
      const employeeEmail = empProfile?.email || ''
      const alloc = plan.month_allocations || {}
      const plannedDays = Number(alloc[monthStr] ?? alloc[targetMonth] ?? 0)

      const bundle = {
        employee_name: plan.employee_name || empProfile?.full_name || '',
        department: departmentName,
        rep_email: repEmail,
        employee_email: employeeEmail,
        month: MONTH_NAMES[targetMonth - 1],
        month_number: targetMonth,
        year: targetYear,
        planned_days: plannedDays
      }

      const webhookRes = await fetch(MAKE_LEAVE_PLANNER_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bundle)
      })

      results.push({
        employee_name: bundle.employee_name,
        ok: webhookRes.ok,
        status: webhookRes.status
      })
    }

    if (!forceRun) {
      await supabase
        .from('leave_planner_reminder_settings')
        .update({ last_sent_at: now.toISOString(), updated_at: now.toISOString() })
        .eq('id', 'default')
    }

    return res.status(200).json({
      success: true,
      year: targetYear,
      month: MONTH_NAMES[targetMonth - 1],
      month_number: targetMonth,
      total_scheduled: scheduledPlans.length,
      sent: results.filter(r => r.ok).length,
      results
    })
  } catch (err) {
    console.error('Leave planner reminders error:', err)
    return res.status(500).json({ success: false, error: err.message })
  }
}
