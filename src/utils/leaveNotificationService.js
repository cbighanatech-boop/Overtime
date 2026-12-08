import { supabase } from '../supabase/client'
import { format, parseISO } from 'date-fns'

/**
 * Automated Service to notify department supervisor(s) via email and in-app alert
 * when a Leave request is placed.
 * Automatically constructs the direct one-click approval link for the supervisor.
 */

export const notifySupervisorsOfLeaveRequest = async ({
  leaveRequest,
  employee,
  leaveType,
  departmentName,
  outstandingBalance,
  repProfile
}) => {
  if (!leaveRequest || !employee) return { success: false, error: 'Missing request details' }

  try {
    // 1. Resolve Department ID for the Employee
    let targetDeptId = employee.department_id || employee.departments?.id || leaveRequest.department_id

    // Fallback: If no department ID found, look up department table by department name
    const effectiveDeptName = departmentName || employee.departments?.name || ''
    if (!targetDeptId && effectiveDeptName) {
      const { data: deptRecord } = await supabase
        .from('departments')
        .select('id, name')
        .ilike('name', effectiveDeptName.trim())
        .maybeSingle()
      if (deptRecord?.id) {
        targetDeptId = deptRecord.id
      }
    }

    // 2. Fetch active supervisors for this department
    let supQuery = supabase
      .from('profiles')
      .select('id, full_name, email, role, department_id')
      .eq('is_active', true)
      .or('role.ilike.supervisor,role.ilike.sup')

    if (targetDeptId) {
      supQuery = supQuery.eq('department_id', targetDeptId)
    }

    const { data: supervisors, error: supError } = await supQuery
    if (supError) {
      console.warn('Supervisor lookup notice:', supError.message)
    }

    // Filter supervisors with a valid email
    let recipients = (supervisors || []).filter(s => s.email && s.email.includes('@'))

    // If no direct supervisor with valid email for this department, look for system Admins
    if (recipients.length === 0) {
      const { data: adminFallbacks } = await supabase
        .from('profiles')
        .select('id, full_name, email, role')
        .eq('is_active', true)
        .or('role.ilike.admin,role.ilike.administrator')

      recipients = (adminFallbacks || []).filter(s => s.email && s.email.includes('@'))
    }

    if (recipients.length === 0) {
      console.warn('No supervisor or admin found to notify for department:', effectiveDeptName)
      return { success: false, warning: 'No supervisor email found on file' }
    }

    // Format dates and details
    const startFormatted = leaveRequest.start_date
      ? format(parseISO(leaveRequest.start_date), 'dd MMM yyyy')
      : leaveRequest.start_date
    const endFormatted = leaveRequest.end_date
      ? format(parseISO(leaveRequest.end_date), 'dd MMM yyyy')
      : leaveRequest.end_date

    const employeeName = employee.full_name || leaveRequest.employee_name
    const staffId = employee.staff_id || leaveRequest.employee_id
    const leaveCategory = leaveType?.name || 'Leave'
    const totalDays = leaveRequest.total_days
    const balanceDays = outstandingBalance !== undefined && outstandingBalance !== null
      ? `${outstandingBalance} days remaining`
      : 'Calculated upon review'

    const repName = repProfile?.full_name || 'Department Representative'
    const repEmail = repProfile?.email || ''

    // 3. Direct Click-to-Approve URL for the Supervisor
    const origin = typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : 'https://cbi-overtime-app.vercel.app'

    const approvalUrl = `${origin}/leave/requests/${leaveRequest.id}?action=approve`

    // Subject clearly features person's name and leave start/end dates
    const subject = `[Action Required: Leave Approval] ${employeeName} | ${startFormatted} to ${endFormatted} (${leaveCategory})`

    // Plain text email body with direct clickable link
    const emailBody = `
Dear Supervisor,

A new employee leave application has been processed by Representative ${repName} in the CBI Leave Management App and is awaiting your review and approval.

--------------------------------------------------
LEAVE APPLICATION DETAILS:
• Person Applying for Leave: ${employeeName}
• Staff ID: ${staffId}
• Department: ${effectiveDeptName || 'Department'}
• Leave Category: ${leaveCategory}
• Start Date: ${startFormatted}
• End Date: ${endFormatted}
• Total Working Days: ${totalDays} Day${Number(totalDays) === 1 ? '' : 's'}
• Current Outstanding Balance: ${balanceDays}
• Reason / Purpose: "${leaveRequest.reason || 'None specified'}"
• Relief Staff: ${leaveRequest.relief_staff_name || 'None specified'}
• Emergency Phone: ${leaveRequest.contact_phone || 'None specified'}
--------------------------------------------------

==================================================
ACTION REQUIRED: REVIEW & APPROVE
Click the link below to approve or decline this leave request:
${approvalUrl}
==================================================

Warm regards,
${repName}
CBI Ghana Limited • Leave & Attendance System
`.trim()

    // HTML email body with branded CBI Green CTA button and highlighted key fields
    const emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 620px; margin: 0 auto; padding: 20px; border: 1px solid #E5E7EB; border-radius: 12px; background: #ffffff;">
        <div style="background-color: #006939; color: white; padding: 18px 24px; border-radius: 8px 8px 0 0;">
          <h2 style="margin: 0; font-size: 18px; letter-spacing: 0.5px;">CBI LEAVE APPLICATION NOTIFICATION</h2>
          <p style="margin: 4px 0 0 0; font-size: 12px; opacity: 0.9;">Action Required: Department Supervisor Approval</p>
        </div>
        <div style="padding: 24px 22px; background-color: #FFFFFF;">
          <p style="color: #374151; font-size: 14px; margin-top: 0; line-height: 1.5;">
            A new employee leave application has been processed by Representative <strong>${repName}</strong> and requires your review and approval:
          </p>

          <!-- Highlight Box: Person & Dates -->
          <div style="background-color: #F0FDF4; border: 1px solid #BBF7D0; border-radius: 10px; padding: 16px; margin: 18px 0;">
            <div style="font-size: 16px; font-weight: bold; color: #166534; margin-bottom: 6px;">
              ${employeeName} <span style="font-size: 13px; font-weight: normal; color: #4B5563;">(${staffId})</span>
            </div>
            <div style="font-size: 14px; color: #15803D; font-weight: bold; margin-bottom: 4px;">
              Leave Period: ${startFormatted} &mdash; ${endFormatted}
            </div>
            <div style="font-size: 12px; color: #4B5563;">
              Duration: <strong>${totalDays} Working Day${Number(totalDays) === 1 ? '' : 's'}</strong> &bull; Category: <strong>${leaveCategory}</strong>
            </div>
          </div>
          
          <table style="width: 100%; border-collapse: collapse; margin: 20px 0; font-size: 13px;">
            <tr style="border-bottom: 1px solid #F3F4F6;">
              <td style="padding: 10px 0; color: #6B7280; font-weight: bold; width: 40%;">Person Applying:</td>
              <td style="padding: 10px 0; color: #111827; font-weight: bold;">${employeeName} (${staffId})</td>
            </tr>
            <tr style="border-bottom: 1px solid #F3F4F6;">
              <td style="padding: 10px 0; color: #6B7280; font-weight: bold;">Start Date:</td>
              <td style="padding: 10px 0; color: #111827; font-weight: bold;">${startFormatted}</td>
            </tr>
            <tr style="border-bottom: 1px solid #F3F4F6;">
              <td style="padding: 10px 0; color: #6B7280; font-weight: bold;">End Date:</td>
              <td style="padding: 10px 0; color: #111827; font-weight: bold;">${endFormatted}</td>
            </tr>
            <tr style="border-bottom: 1px solid #F3F4F6;">
              <td style="padding: 10px 0; color: #6B7280; font-weight: bold;">Total Days:</td>
              <td style="padding: 10px 0; color: #111827; font-weight: bold;">${totalDays} Working Day${Number(totalDays) === 1 ? '' : 's'}</td>
            </tr>
            <tr style="border-bottom: 1px solid #F3F4F6;">
              <td style="padding: 10px 0; color: #6B7280; font-weight: bold;">Department:</td>
              <td style="padding: 10px 0; color: #111827;">${effectiveDeptName || 'Department'}</td>
            </tr>
            <tr style="border-bottom: 1px solid #F3F4F6;">
              <td style="padding: 10px 0; color: #6B7280; font-weight: bold;">Leave Category:</td>
              <td style="padding: 10px 0; color: #006939; font-weight: bold;">${leaveCategory}</td>
            </tr>
            <tr style="border-bottom: 1px solid #F3F4F6;">
              <td style="padding: 10px 0; color: #6B7280; font-weight: bold;">Outstanding Balance:</td>
              <td style="padding: 10px 0; color: #006939; font-weight: bold;">${balanceDays}</td>
            </tr>
            <tr style="border-bottom: 1px solid #F3F4F6;">
              <td style="padding: 10px 0; color: #6B7280; font-weight: bold;">Reason / Purpose:</td>
              <td style="padding: 10px 0; color: #374151;">${leaveRequest.reason || 'None specified'}</td>
            </tr>
            ${leaveRequest.relief_staff_name ? `
            <tr style="border-bottom: 1px solid #F3F4F6;">
              <td style="padding: 10px 0; color: #6B7280; font-weight: bold;">Relief Staff:</td>
              <td style="padding: 10px 0; color: #374151;">${leaveRequest.relief_staff_name}</td>
            </tr>` : ''}
          </table>

          <!-- Direct Click-to-Approve Button -->
          <div style="margin: 30px 0 20px 0; text-align: center;">
            <a href="${approvalUrl}" style="background-color: #006939; color: #ffffff; padding: 14px 32px; text-decoration: none; border-radius: 8px; font-weight: bold; font-size: 14px; display: inline-block; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
              ✓ Click Here to Review &amp; Approve Leave
            </a>
          </div>

          <p style="text-align: center; font-size: 12px; color: #6B7280; margin: 15px 0 0 0;">
            Or copy and paste this link in your browser:<br/>
            <a href="${approvalUrl}" style="color: #006939; word-break: break-all;">${approvalUrl}</a>
          </p>
        </div>
        <div style="background-color: #F9FAFB; padding: 12px; border-top: 1px solid #E5E7EB; text-align: center; font-size: 11px; color: #9CA3AF;">
          CBI Ghana Limited • Internal Time &amp; Attendance and Leave System
        </div>
      </div>
    `.trim()

    // 4. Automated Dispatch:
    // Primary: Call Vercel Serverless Function /api/send-leave-notification (which holds Microsoft 365 SMTP secrets)
    let emailDispatched = false
    let dispatchProvider = 'None'
    const payload = {
      recipients: recipients.map(s => ({ name: s.full_name, email: s.email })),
      senderName: repName,
      senderEmail: repEmail,
      replyTo: repEmail,
      subject,
      text: emailBody,
      html: emailHtml,
      approvalUrl,
      leaveRequestId: leaveRequest.id,
      employeeName,
      staffId,
      leaveCategory,
      totalDays,
      startDate: startFormatted,
      endDate: endFormatted,
      outstandingBalance: balanceDays,
      departmentName: effectiveDeptName
    }

    try {
      const apiRes = await fetch('/api/send-leave-notification', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })
      if (apiRes.ok) {
        const resData = await apiRes.json()
        if (resData.success && resData.provider !== 'Queued') {
          emailDispatched = true
          dispatchProvider = resData.provider
        }
      } else {
        const errJson = await apiRes.json().catch(() => ({}))
        console.warn('Vercel /api/send-leave-notification returned:', errJson.error || apiRes.statusText)
      }
    } catch (apiErr) {
      console.warn('Vercel API endpoint unreachable:', apiErr.message)
    }

    // Secondary fallback: Supabase Edge Function if Vercel serverless wasn't dispatched
    if (!emailDispatched) {
      try {
        const { data: fnData, error: fnError } = await supabase.functions.invoke('send-leave-notification', {
          body: payload
        })
        if (!fnError && fnData?.success && fnData.provider !== 'Queued') {
          emailDispatched = true
          dispatchProvider = fnData.provider
        }
      } catch (invokeErr) {
        console.warn('Edge Function send-leave-notification fallback notice:', invokeErr.message)
      }
    }

    // 4. Save audit notification record in database
    for (const sup of recipients) {
      try {
        await supabase.from('leave_notifications').insert({
          leave_request_id: leaveRequest.id,
          recipient_email: sup.email,
          recipient_name: sup.full_name,
          sender_name: repName,
          sender_email: repEmail,
          subject,
          body: emailBody,
          status: 'Sent'
        })
      } catch (_) {
        // Table optional
      }
    }

    return {
      success: true,
      recipients: recipients.map(s => `${s.full_name} (${s.email})`),
      recipientEmails: recipients.map(s => s.email).filter(Boolean).join(', '),
      approvalUrl,
      emailDispatched,
      provider: dispatchProvider
    }

  } catch (err) {
    console.error('Leave notification error:', err)
    return { success: false, error: err.message }
  }
}

const MAKE_LEAVE_WEBHOOK_URL = 'https://hook.eu2.make.com/wwpv1wp7xhg8g2kyzmpqkfqxgc96q2h4'
const MAKE_LEAVE_REVIEW_WEBHOOK_URL = 'https://hook.eu2.make.com/4y8qjw0au5t636ko4qpl8j012p8ustx8'
const MAKE_LEAVE_PLANNER_WEBHOOK_URL = 'https://hook.eu2.make.com/34f9nctbk566tanj9i6yai7czwae9qir'

const postToMakeWebhook = async (url, payload, label) => {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })

    if (!response.ok) {
      console.warn(`Make.com ${label} webhook returned non-OK status:`, response.status)
      return { success: false, status: response.status }
    }

    return { success: true }
  } catch (err) {
    console.warn(`Make.com ${label} webhook error:`, err.message)
    return { success: false, error: err.message }
  }
}

/**
 * Sends leave request summary data to the Make.com webhook when a leave request is submitted.
 */
export const sendLeaveRequestWebhook = ({
  employeeName,
  leaveType,
  daysRequested,
  startDate,
  endDate,
  reason,
  supervisorEmail,
  outstandingLeaveDays
}) =>
  postToMakeWebhook(
    MAKE_LEAVE_WEBHOOK_URL,
    {
      employee_name: employeeName,
      leave_type: leaveType,
      days_requested: daysRequested,
      start_date: startDate,
      end_date: endDate,
      reason,
      supervisor_email: supervisorEmail || '',
      outstanding_leave_days: outstandingLeaveDays ?? null
    },
    'leave'
  )

/**
 * Sends leave approval/decline decision data to the Make.com webhook.
 */
export const sendLeaveReviewWebhook = ({
  employeeName,
  employeeEmail,
  repEmail,
  daysRequested,
  decision,
  approvalDateTime,
  declineReason
}) =>
  postToMakeWebhook(
    MAKE_LEAVE_REVIEW_WEBHOOK_URL,
    {
      employee_name: employeeName,
      employee_email: employeeEmail || '',
      rep_email: repEmail || '',
      days_requested: daysRequested ?? null,
      decision,
      approval_date_time: approvalDateTime,
      decline_reason: decision === 'Declined' ? (declineReason || '') : ''
    },
    'leave review'
  )

/**
 * Sends each scheduled Leave Planner employee as its own webhook bundle
 * (one POST per employee) so Make.com outputs one bundle per employee.
 */
export const sendLeavePlannerBundles = async (bundles = []) => {
  if (!bundles.length) return { success: true, total: 0, sent: 0, results: [] }
  const results = []
  for (const bundle of bundles) {
    const res = await postToMakeWebhook(MAKE_LEAVE_PLANNER_WEBHOOK_URL, bundle, 'leave planner')
    results.push({ employee_name: bundle.employee_name, ...res })
  }
  const sent = results.filter(r => r.success).length
  return {
    success: sent === bundles.length,
    total: bundles.length,
    sent,
    results
  }
}

const MONTH_NAMES_LIST = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
]

const parsePlannerDoe = (raw) => {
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

const computePlannerEntitlement = (emp, forYear) => {
  if (!emp) return 21
  const isNonNative = (emp.native_status || '').toString().trim().toLowerCase() === 'non-native'
  const monthlyRate = isNonNative ? 2.0 : 1.75
  const baseDays = isNonNative ? 24 : 21
  const parsed = parsePlannerDoe(emp.date_of_engagement)
  if (!parsed) return baseDays
  if (parsed.year === forYear) {
    return Math.round(Math.max(0, 12 - parsed.month + 1) * monthlyRate * 100) / 100
  }
  if (parsed.year > forYear) return 0
  const tenure = Math.max(0, forYear - parsed.year)
  const bonus = tenure === 3 || tenure === 4 ? 3 : tenure >= 5 ? 4 : 0
  return baseDays + bonus
}

/**
 * Automatic client-side scheduler check (runs for Admins while in the Leave App).
 * Dispatches scheduled Leave Planner bundles automatically once the configured date & UTC time arrive.
 */
export const runScheduledLeavePlannerCheck = async () => {
  try {
    const now = new Date()
    const todayDateStr = now.toISOString().slice(0, 10)
    const lockKey = `cbi_leave_planner_sent_${todayDateStr}`
    if (typeof localStorage !== 'undefined' && localStorage.getItem(lockKey) === '1') {
      return { skipped: true, reason: 'Already dispatched today (local lock).' }
    }

    let settings = null
    const { data: dbSettings, error: dbErr } = await supabase
      .from('leave_planner_reminder_settings')
      .select('*')
      .eq('id', 'default')
      .maybeSingle()

    if (!dbErr && dbSettings) {
      settings = dbSettings
    } else if (typeof localStorage !== 'undefined') {
      const cached = localStorage.getItem('cbi_leave_planner_schedule')
      if (cached) settings = JSON.parse(cached)
    }

    if (!settings || !settings.is_enabled) {
      return { skipped: true, reason: 'Schedule disabled or not configured.' }
    }

    const todayDay = now.getUTCDate()
    const configuredDays = Array.isArray(settings.days_of_month) ? settings.days_of_month : [1, 15]
    if (!configuredDays.includes(todayDay)) {
      return { skipped: true, reason: 'Today is not a scheduled day.' }
    }

    const [cfgHourStr = '8', cfgMinStr = '0'] = String(settings.send_time || '08:00').split(':')
    const cfgMinutes = parseInt(cfgHourStr, 10) * 60 + parseInt(cfgMinStr, 10)
    const currentMinutes = now.getUTCHours() * 60 + now.getUTCMinutes()
    if (Number.isNaN(cfgMinutes) || currentMinutes < cfgMinutes) {
      return { skipped: true, reason: 'Before scheduled time.' }
    }

    const lastSentDateStr = settings.last_sent_at ? new Date(settings.last_sent_at).toISOString().slice(0, 10) : null
    if (lastSentDateStr === todayDateStr) {
      if (typeof localStorage !== 'undefined') localStorage.setItem(lockKey, '1')
      return { skipped: true, reason: 'Already dispatched today.' }
    }

    // Set local lock immediately to prevent concurrent interval runs
    if (typeof localStorage !== 'undefined') localStorage.setItem(lockKey, '1')

    const targetYear = now.getUTCFullYear()
    const targetMonth = now.getUTCMonth() + 1
    const monthStr = String(targetMonth)

    const [
      { data: plans },
      { data: profiles },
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

    const bundles = (plans || [])
      .filter(plan => {
        const alloc = plan.month_allocations || {}
        return Number(alloc[monthStr] ?? alloc[targetMonth] ?? 0) > 0
      })
      .map(plan => {
        const empProfile =
          profileByStaffId.get(plan.employee_id) ||
          profileByName.get((plan.employee_name || '').trim().toLowerCase())

        const deptId = plan.department_id || empProfile?.department_id || null
        const alloc = plan.month_allocations || {}
        const plannedDays = Number(alloc[monthStr] ?? alloc[targetMonth] ?? 0)
        const staffKey = empProfile?.staff_id || plan.employee_id

        const customEnt = (customBals || []).find(
          b => b.employee_id === staffKey && (!annualTypeId || b.leave_type_id === annualTypeId)
        )
        const entitled = customEnt && customEnt.entitled_days !== null && customEnt.entitled_days !== undefined
          ? Number(customEnt.entitled_days)
          : computePlannerEntitlement(empProfile, targetYear)

        const approvedDays = (approvedReqs || [])
          .filter(r =>
            (!annualTypeId || r.leave_type_id === annualTypeId) &&
            (r.employee_id === staffKey || r.employee_name === (plan.employee_name || empProfile?.full_name))
          )
          .reduce((sum, r) => sum + Number(r.total_days || 0), 0)

        return {
          employee_name: plan.employee_name || empProfile?.full_name || '',
          department: (deptId && deptMap.get(deptId)) || '',
          rep_email: (deptId && repsByDept.get(deptId)?.join(', ')) || '',
          employee_email: empProfile?.email || '',
          month: MONTH_NAMES_LIST[targetMonth - 1],
          month_number: targetMonth,
          year: targetYear,
          planned_days: plannedDays,
          outstanding_leave_balance: Math.max(0, Number((entitled - approvedDays).toFixed(2)))
        }
      })

    const sendRes = await sendLeavePlannerBundles(bundles, {
      month: MONTH_NAMES_LIST[targetMonth - 1],
      monthNumber: targetMonth,
      year: targetYear
    })

    if (sendRes.success) {
      await supabase
        .from('leave_planner_reminder_settings')
        .update({ last_sent_at: now.toISOString(), updated_at: now.toISOString() })
        .eq('id', 'default')
    } else if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(lockKey)
    }

    return { dispatched: true, total: bundles.length, success: sendRes.success }
  } catch (err) {
    console.warn('Scheduled leave planner check error:', err.message)
    return { error: err.message }
  }
}
