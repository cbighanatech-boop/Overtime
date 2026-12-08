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

const parseDoe = (raw) => {
  if (!raw) return null
  const str = String(raw).trim()
  const iso = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]) }
  const dmy = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/)
  if (dmy) return { year: Number(dmy[3]), month: Number(dmy[2]) }
  const d = new Date(str)
  if (!Number.isNaN(d.getTime())) return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 }
  return null
}

const computeAnnualEntitlement = (emp, forYear) => {
  if (!emp) return 21
  const isNonNative = (emp.native_status || '').toString().trim().toLowerCase() === 'non-native'
  const monthlyRate = isNonNative ? 2.0 : 1.75
  const baseDays = isNonNative ? 24 : 21
  const parsed = parseDoe(emp.date_of_engagement)
  if (!parsed) return baseDays
  if (parsed.year === forYear) {
    return Math.round(Math.max(0, 12 - parsed.month + 1) * monthlyRate * 100) / 100
  }
  if (parsed.year > forYear) return 0
  const tenure = Math.max(0, forYear - parsed.year)
  const bonus = tenure === 3 || tenure === 4 ? 3 : tenure >= 5 ? 4 : 0
  return baseDays + bonus
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')

  if (req.method === 'OPTIONS') {
    return res.status(200).end()
  }

  const supabaseUrl =
    process.env.SUPABASE_URL ||
    process.env.VITE_SUPABASE_URL ||
    'https://uwphxlefoexkanpsptqt.supabase.co'
  const supabaseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY ||
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InV3cGh4bGVmb2V4a2FucHNwdHF0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk1MDUxMzIsImV4cCI6MjA5NTA4MTEzMn0.RQah-7Ht3-0t6i1f_8taPswRKhU0WfZWmtdFdt1a1cg'

  try {
    const now = new Date()
    const targetYear = Number(req.query?.year || req.body?.year || now.getUTCFullYear())
    const targetMonth = Number(req.query?.month || req.body?.month || now.getUTCMonth() + 1)
    const forceRun = req.query?.force === '1' || req.body?.force === true

    if (targetMonth < 1 || targetMonth > 12) {
      return res.status(400).json({ success: false, error: 'Month must be between 1 and 12.' })
    }

    const authHeader = req.headers?.authorization
    const supabase = createClient(
      supabaseUrl,
      supabaseKey,
      !process.env.SUPABASE_SERVICE_ROLE_KEY && authHeader
        ? { global: { headers: { Authorization: authHeader } } }
        : undefined
    )

    // Handle Admin schedule save via service role (avoids client RLS issues)
    if (req.method === 'POST' && req.body?.action === 'save_schedule') {
      const token = authHeader?.replace(/^Bearer\s+/i, '').trim()
      if (!token) {
        return res.status(401).json({ success: false, error: 'Missing authorization token.' })
      }
      const { data: authData, error: authErr } = await supabase.auth.getUser(token)
      if (authErr || !authData?.user) {
        return res.status(401).json({ success: false, error: 'Invalid session token.' })
      }
      const { data: callerProfile } = await supabase
        .from('profiles')
        .select('id, role')
        .eq('id', authData.user.id)
        .maybeSingle()

      if ((callerProfile?.role || '').toLowerCase() !== 'admin') {
        return res.status(403).json({ success: false, error: 'Only Admins can update reminder schedule.' })
      }

      const scheduleRow = {
        id: 'default',
        is_enabled: Boolean(req.body.is_enabled),
        days_of_month: Array.isArray(req.body.days_of_month) ? req.body.days_of_month : [1, 15],
        send_time: String(req.body.send_time || '08:00'),
        last_sent_at: null,
        updated_by: callerProfile.id,
        updated_at: new Date().toISOString()
      }

      const { data: savedRow, error: saveErr } = await supabase
        .from('leave_planner_reminder_settings')
        .upsert(scheduleRow, { onConflict: 'id' })
        .select()
        .single()

      if (saveErr) {
        return res.status(500).json({ success: false, error: saveErr.message })
      }
      return res.status(200).json({ success: true, settings: savedRow })
    }

    // Check Admin-configured schedule unless forceRun is requested
    if (!forceRun) {
      let { data: settings, error: settingsErr } = await supabase
        .from('leave_planner_reminder_settings')
        .select('*')
        .eq('id', 'default')
        .maybeSingle()

      if (settingsErr) {
        return res.status(200).json({
          success: false,
          skipped: true,
          using_service_role: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
          reason: `Could not read schedule settings (${settingsErr.message}). Ensure the table migration has been run.`
        })
      }

      // Auto-create the default row if table exists but has no row yet
      if (!settings) {
        const defaultRow = {
          id: 'default',
          is_enabled: true,
          days_of_month: [1, 15],
          send_time: '08:00',
          updated_at: now.toISOString()
        }
        const { data: seededRow, error: seedErr } = await supabase
          .from('leave_planner_reminder_settings')
          .upsert(defaultRow, { onConflict: 'id' })
          .select()
          .maybeSingle()

        if (seedErr || !seededRow) {
          return res.status(200).json({
            success: false,
            skipped: true,
            using_service_role: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
            reason: `Schedule settings row missing and could not auto-create (${seedErr?.message || 'check SUPABASE_SERVICE_ROLE_KEY'}).`
          })
        }
        settings = seededRow
      }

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

        const [cfgHourStr = '8', cfgMinStr = '0'] = String(settings.send_time || '08:00').split(':')
        const cfgMinutes = parseInt(cfgHourStr, 10) * 60 + parseInt(cfgMinStr, 10)
        const currentMinutes = now.getUTCHours() * 60 + now.getUTCMinutes()
        if (!Number.isNaN(cfgMinutes) && currentMinutes < cfgMinutes) {
          return res.status(200).json({
            success: true,
            skipped: true,
            reason: `Current UTC time is before configured send_time (${settings.send_time}).`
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

    const [
      { data: plans, error: planErr },
      { data: profiles, error: profErr },
      { data: departments },
      { data: leaveTypes },
      { data: approvedReqs },
      { data: customBals }
    ] = await Promise.all([
      supabase.from('leave_plans').select('*').eq('year', targetYear),
      supabase
        .from('profiles')
        .select('id, staff_id, full_name, email, role, department_id, date_of_engagement, native_status, is_active')
        .eq('is_active', true),
      supabase.from('departments').select('id, name'),
      supabase.from('leave_types').select('id, name'),
      supabase
        .from('leave_requests')
        .select('employee_id, employee_name, leave_type_id, total_days')
        .eq('status', 'Approved')
        .gte('start_date', `${targetYear}-01-01`)
        .lte('start_date', `${targetYear}-12-31`),
      supabase.from('leave_balances').select('employee_id, leave_type_id, entitled_days').eq('year', targetYear)
    ])

    if (planErr) throw planErr
    if (profErr) throw profErr

    const annualTypeId = (leaveTypes || []).find(
      lt => (lt.name || '').trim().toLowerCase() === 'annual leave'
    )?.id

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

    const bundles = scheduledPlans.map(plan => {
      const empProfile =
        profileByStaffId.get(plan.employee_id) ||
        profileByName.get((plan.employee_name || '').trim().toLowerCase())

      const deptId = plan.department_id || empProfile?.department_id || null
      const departmentName = (deptId && deptMap.get(deptId)) || ''
      const repEmail = (deptId && repsByDept.get(deptId)?.join(', ')) || ''
      const employeeEmail = empProfile?.email || ''
      const alloc = plan.month_allocations || {}
      const plannedDays = Number(alloc[monthStr] ?? alloc[targetMonth] ?? 0)

      const staffKey = empProfile?.staff_id || plan.employee_id
      const customEnt = (customBals || []).find(
        b => b.employee_id === staffKey && (!annualTypeId || b.leave_type_id === annualTypeId)
      )
      const entitled = customEnt && customEnt.entitled_days !== null && customEnt.entitled_days !== undefined
        ? Number(customEnt.entitled_days)
        : computeAnnualEntitlement(empProfile, targetYear)

      const approvedDays = (approvedReqs || [])
        .filter(r =>
          (!annualTypeId || r.leave_type_id === annualTypeId) &&
          (r.employee_id === staffKey || r.employee_name === (plan.employee_name || empProfile?.full_name))
        )
        .reduce((sum, r) => sum + Number(r.total_days || 0), 0)

      const outstandingLeaveBalance = Math.max(0, Number((entitled - approvedDays).toFixed(2)))

      return {
        employee_name: plan.employee_name || empProfile?.full_name || '',
        department: departmentName,
        rep_email: repEmail,
        employee_email: employeeEmail,
        month: MONTH_NAMES[targetMonth - 1],
        month_number: targetMonth,
        year: targetYear,
        planned_days: plannedDays,
        outstanding_leave_balance: outstandingLeaveBalance
      }
    })

    const dispatchResults = []
    for (const bundle of bundles) {
      const webhookRes = await fetch(MAKE_LEAVE_PLANNER_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bundle)
      })
      dispatchResults.push({
        employee_name: bundle.employee_name,
        ok: webhookRes.ok,
        status: webhookRes.status
      })
    }

    const webhookOk = bundles.length === 0 || dispatchResults.every(r => r.ok)
    const webhookStatus = dispatchResults.length > 0 ? dispatchResults[0].status : null

    if (!forceRun) {
      await supabase
        .from('leave_planner_reminder_settings')
        .update({ last_sent_at: now.toISOString(), updated_at: now.toISOString() })
        .eq('id', 'default')
    }

    return res.status(200).json({
      success: webhookOk,
      using_service_role: Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY),
      current_utc_time: now.toISOString(),
      year: targetYear,
      month: MONTH_NAMES[targetMonth - 1],
      month_number: targetMonth,
      plans_found: (plans || []).length,
      profiles_found: (profiles || []).length,
      total_scheduled: bundles.length,
      sent: dispatchResults.filter(r => r.ok).length,
      webhook_status: webhookStatus,
      results: dispatchResults,
      bundles
    })
  } catch (err) {
    console.error('Leave planner reminders error:', err)
    return res.status(500).json({ success: false, error: err.message })
  }
}
