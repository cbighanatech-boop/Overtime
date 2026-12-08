import React, { useState, useEffect, useMemo } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { supabase } from '../../supabase/client'
import { useAuth } from '../../context/AuthContext'
import { isAdmin, isRep, isSupervisor } from '../../utils/roleHelpers'
import { 
  isEligibleForLeave, 
  calculatePlannerAnnualEntitlement, 
  getTenureYears, 
  parseEngagementDate,
  LEAVE_YEARS,
  logLeaveAuditEvent
} from '../../utils/leaveHelpers'
import { sendLeavePlannerBundles } from '../../utils/leaveNotificationService'
import * as XLSX from 'xlsx'
import { 
  CalendarRange, 
  Save, 
  Download, 
  FileSpreadsheet, 
  Search, 
  Filter, 
  Users, 
  CheckCircle2, 
  AlertCircle, 
  AlertTriangle, 
  Loader2, 
  RefreshCw, 
  Sparkles, 
  ChevronRight, 
  Info,
  Calendar,
  Layers,
  Edit3,
  X,
  Check,
  MessageSquare,
  Send,
  Clock
} from 'lucide-react'
import toast from 'react-hot-toast'
import { format } from 'date-fns'

const MONTHS = [
  { num: 1, name: 'January', short: 'Jan' },
  { num: 2, name: 'February', short: 'Feb' },
  { num: 3, name: 'March', short: 'Mar' },
  { num: 4, name: 'April', short: 'Apr' },
  { num: 5, name: 'May', short: 'May' },
  { num: 6, name: 'June', short: 'Jun' },
  { num: 7, name: 'July', short: 'Jul' },
  { num: 8, name: 'August', short: 'Aug' },
  { num: 9, name: 'September', short: 'Sep' },
  { num: 10, name: 'October', short: 'Oct' },
  { num: 11, name: 'November', short: 'Nov' },
  { num: 12, name: 'December', short: 'Dec' },
]

export const TeamLeavePlannerPage = () => {
  const { profile } = useAuth()
  const navigate = useNavigate()

  // State
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [sendingReminders, setSendingReminders] = useState(false)
  const [reminderMonth, setReminderMonth] = useState(new Date().getMonth() + 1)
  const [repsByDept, setRepsByDept] = useState({})
  const [scheduleModalOpen, setScheduleModalOpen] = useState(false)
  const [savingSchedule, setSavingSchedule] = useState(false)
  const [scheduleEnabled, setScheduleEnabled] = useState(true)
  const [scheduleDays, setScheduleDays] = useState([1, 15])
  const [scheduleTime, setScheduleTime] = useState('08:00')
  const [cronTestResult, setCronTestResult] = useState(null)
  const [testingCron, setTestingCron] = useState(false)
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false)

  // Filters
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear())
  const [selectedDept, setSelectedDept] = useState('All')
  const [searchTerm, setSearchTerm] = useState('')

  // Data
  const [departments, setDepartments] = useState([])
  const [employees, setEmployees] = useState([])
  const [plans, setPlans] = useState({}) // { [staff_id]: { selectedMonths: [3, 8], monthAllocations: { 3: 10, 8: 11 }, notes: '', totalPlannedDays: 21 } }
  const [approvedRequests, setApprovedRequests] = useState([])
  const [annualTypeId, setAnnualTypeId] = useState(null)
  const [customBalances, setCustomBalances] = useState([])

  // Modal for editing employee planning notes
  const [editingEmployeeNotes, setEditingEmployeeNotes] = useState(null)
  const [notesText, setNotesText] = useState('')

  // Modal for quick-populating annual leave days
  const [populatingEmployee, setPopulatingEmployee] = useState(null)
  const [populateMode, setPopulateMode] = useState('single')
  const [populateMonth, setPopulateMonth] = useState(8)
  const [splitMonth1, setSplitMonth1] = useState(4)
  const [splitDays1, setSplitDays1] = useState('10')
  const [splitMonth2, setSplitMonth2] = useState(8)
  const [splitDays2, setSplitDays2] = useState('11')

  // ── 1. Fetch Department, Employee & Plan Data ──────────────────────────────
  const fetchPlannerData = async () => {
    if (!profile) return
    setLoading(true)
    try {
      // 1. Fetch departments
      const { data: deptData } = await supabase.from('departments').select('*').order('name')
      const depts = deptData || []
      setDepartments(depts)

      // Set initial department
      if (!isAdmin(profile) && profile.department_id) {
        setSelectedDept(profile.department_id)
      }

      // 2. Fetch active eligible CBI employees (excludes Abanach, must have CBI/XXX ID)
      let empQuery = supabase
        .from('profiles')
        .select(`
          id, 
          staff_id, 
          full_name, 
          email,
          company, 
          department_id, 
          date_of_engagement, 
          native_status, 
          departments (id, name)
        `)
        .eq('is_active', true)
        .neq('company', 'Abanach')
        .order('full_name')

      if (!isAdmin(profile) && profile.department_id) {
        empQuery = empQuery.eq('department_id', profile.department_id)
      }

      const { data: empData, error: empError } = await empQuery
      if (empError) throw empError

      const eligible = (empData || []).filter(isEligibleForLeave)
      setEmployees(eligible)

      // Fetch active Departmental Reps (for monthly reminder webhook bundles)
      const { data: repProfiles } = await supabase
        .from('profiles')
        .select('department_id, email, role')
        .eq('is_active', true)
        .ilike('role', 'rep')

      const repMap = {}
      ;(repProfiles || []).forEach(r => {
        if (r.department_id && r.email) {
          repMap[r.department_id] = repMap[r.department_id]
            ? `${repMap[r.department_id]}, ${r.email}`
            : r.email
        }
      })
      setRepsByDept(repMap)

      // Fetch Admin-configured monthly reminder schedule
      try {
        const { data: schedData, error: schedErr } = await supabase
          .from('leave_planner_reminder_settings')
          .select('*')
          .eq('id', 'default')
          .maybeSingle()

        if (!schedErr && schedData) {
          setScheduleEnabled(Boolean(schedData.is_enabled))
          setScheduleDays(Array.isArray(schedData.days_of_month) && schedData.days_of_month.length > 0 ? schedData.days_of_month : [1, 15])
          setScheduleTime(schedData.send_time || '08:00')
        } else {
          const cachedSched = localStorage.getItem('cbi_leave_planner_schedule')
          if (cachedSched) {
            const parsed = JSON.parse(cachedSched)
            setScheduleEnabled(Boolean(parsed.is_enabled))
            setScheduleDays(Array.isArray(parsed.days_of_month) ? parsed.days_of_month : [1, 15])
            setScheduleTime(parsed.send_time || '08:00')
          }
        }
      } catch (_) {
        // Table optional until migration is run
      }

      // 3. Fetch approved leave requests, annual leave type, and custom balances for the selected year
      const yearStart = `${selectedYear}-01-01`
      const yearEnd = `${selectedYear}-12-31`
      const [{ data: reqData }, { data: ltData }, { data: cBalData }] = await Promise.all([
        supabase
          .from('leave_requests')
          .select('id, employee_id, employee_name, department_id, leave_type_id, start_date, end_date, total_days, status')
          .eq('status', 'Approved')
          .gte('start_date', yearStart)
          .lte('start_date', yearEnd),
        supabase.from('leave_types').select('id, name'),
        supabase.from('leave_balances').select('employee_id, leave_type_id, entitled_days').eq('year', selectedYear)
      ])

      setApprovedRequests(reqData || [])
      const annualLt = (ltData || []).find(lt => (lt.name || '').trim().toLowerCase() === 'annual leave')
      setAnnualTypeId(annualLt?.id || null)
      setCustomBalances(cBalData || [])

      // 4. Fetch stored leave plans from database (with fallback to localStorage)
      let loadedPlans = {}
      try {
        const { data: planData, error: planError } = await supabase
          .from('leave_plans')
          .select('*')
          .eq('year', selectedYear)

        if (!planError && planData && planData.length > 0) {
          planData.forEach(p => {
            loadedPlans[p.employee_id] = {
              selectedMonths: Array.isArray(p.selected_months) ? p.selected_months : [],
              monthAllocations: typeof p.month_allocations === 'object' && p.month_allocations !== null ? p.month_allocations : {},
              notes: p.notes || '',
              totalPlannedDays: Number(p.total_planned_days || 0)
            }
          })
        }
      } catch (dbErr) {
        console.warn('Could not read from leave_plans table, checking local backup:', dbErr.message)
      }

      // Check localStorage backup if nothing in DB
      if (Object.keys(loadedPlans).length === 0) {
        try {
          const cached = localStorage.getItem(`cbi_leave_plans_${selectedYear}`)
          if (cached) {
            loadedPlans = JSON.parse(cached)
          }
        } catch (_) {}
      }

      setPlans(loadedPlans)
      setHasUnsavedChanges(false)

    } catch (err) {
      console.error('Error fetching planner data:', err)
      toast.error('Failed to load team leave planning data.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    fetchPlannerData()
  }, [profile, selectedYear])

  // ── 2. Update Leave Days for an Employee in a Specific Month ────────────────
  const handleUpdateMonthDays = (emp, monthNum, rawVal) => {
    const staffId = emp.staff_id || emp.full_name
    const currentPlan = plans[staffId] || { selectedMonths: [], monthAllocations: {}, notes: '', totalPlannedDays: 0 }
    const months = [...(currentPlan.selectedMonths || [])]
    const alloc = { ...(currentPlan.monthAllocations || {}) }

    if (rawVal === '' || rawVal === null || rawVal === undefined) {
      delete alloc[monthNum]
      const idx = months.indexOf(monthNum)
      if (idx !== -1) months.splice(idx, 1)
    } else {
      const num = parseFloat(rawVal)
      if (isNaN(num) || num <= 0) {
        delete alloc[monthNum]
        const idx = months.indexOf(monthNum)
        if (idx !== -1) months.splice(idx, 1)
      } else {
        alloc[monthNum] = num
        if (!months.includes(monthNum)) {
          months.push(monthNum)
          months.sort((a, b) => a - b)
        }
      }
    }

    const totalPlannedDays = Object.values(alloc).reduce((sum, d) => sum + Number(d || 0), 0)

    setPlans(prev => ({
      ...prev,
      [staffId]: {
        ...currentPlan,
        selectedMonths: months,
        monthAllocations: alloc,
        totalPlannedDays
      }
    }))
    setHasUnsavedChanges(true)
  }

  // ── 3. Edit Employee Notes Modal ───────────────────────────────────────────
  const handleOpenNotesModal = (emp) => {
    const staffId = emp.staff_id || emp.full_name
    const plan = plans[staffId] || { selectedMonths: [], monthAllocations: {}, notes: '' }
    setEditingEmployeeNotes(emp)
    setNotesText(plan.notes || '')
  }

  const handleSaveNotes = () => {
    if (!editingEmployeeNotes) return
    const staffId = editingEmployeeNotes.staff_id || editingEmployeeNotes.full_name
    const plan = plans[staffId] || { selectedMonths: [], monthAllocations: {}, notes: '' }

    setPlans(prev => ({
      ...prev,
      [staffId]: {
        ...plan,
        notes: notesText.trim()
      }
    }))
    setHasUnsavedChanges(true)
    setEditingEmployeeNotes(null)
    toast.success(`Notes saved for ${editingEmployeeNotes.full_name}`)
  }

  // ── 3b. Quick-Populate Annual Leave Days for Employee ──────────────────────
  const handleOpenPopulateModal = (emp) => {
    const entitled = calculatePlannerAnnualEntitlement(emp, selectedYear)
    setPopulatingEmployee(emp)
    setPopulateMode('single')

    const parsedDoe = parseEngagementDate(emp.date_of_engagement)
    const isProrated = parsedDoe?.year === selectedYear
    const defaultMonth = isProrated ? Math.max(parsedDoe.month, 8) : 8
    setPopulateMonth(defaultMonth)

    const half1 = Math.floor(entitled / 2)
    const half2 = Number((entitled - half1).toFixed(2))
    setSplitMonth1(isProrated ? parsedDoe.month : 4)
    setSplitDays1(String(half1))
    setSplitMonth2(isProrated ? 12 : 8)
    setSplitDays2(String(half2))
  }

  const handleApplyPopulate = () => {
    if (!populatingEmployee) return
    const staffId = populatingEmployee.staff_id || populatingEmployee.full_name
    const entitled = calculatePlannerAnnualEntitlement(populatingEmployee, selectedYear)
    const currentPlan = plans[staffId] || { selectedMonths: [], monthAllocations: {}, notes: '', totalPlannedDays: 0 }
    
    let newAlloc = {}
    let newMonths = []

    if (populateMode === 'single') {
      newAlloc[populateMonth] = entitled
      newMonths = [populateMonth]
    } else {
      const d1 = parseFloat(splitDays1) || 0
      const d2 = parseFloat(splitDays2) || 0
      if (d1 > 0) {
        newAlloc[splitMonth1] = d1
        newMonths.push(splitMonth1)
      }
      if (d2 > 0) {
        newAlloc[splitMonth2] = (newAlloc[splitMonth2] || 0) + d2
        if (!newMonths.includes(splitMonth2)) newMonths.push(splitMonth2)
      }
      newMonths.sort((a, b) => a - b)
    }

    const totalPlannedDays = Object.values(newAlloc).reduce((sum, d) => sum + Number(d || 0), 0)

    setPlans(prev => ({
      ...prev,
      [staffId]: {
        ...currentPlan,
        selectedMonths: newMonths,
        monthAllocations: newAlloc,
        totalPlannedDays
      }
    }))
    setHasUnsavedChanges(true)
    setPopulatingEmployee(null)
    toast.success(`Populated ${totalPlannedDays} planned leave days for ${populatingEmployee.full_name}! Remember to click "Save Plan"`)
  }

  // ── 4. Save Plan Changes to Supabase & Local Cache ─────────────────────────
  const handleSaveAllPlans = async () => {
    setSaving(true)
    try {
      const recordsToUpsert = employees.map(emp => {
        const staffId = emp.staff_id || emp.full_name
        const plan = plans[staffId] || { selectedMonths: [], monthAllocations: {}, notes: '', totalPlannedDays: 0 }
        
        return {
          employee_id: staffId,
          employee_name: emp.full_name,
          department_id: emp.department_id,
          year: selectedYear,
          selected_months: plan.selectedMonths || [],
          month_allocations: plan.monthAllocations || {},
          total_planned_days: plan.totalPlannedDays || 0,
          notes: plan.notes || null,
          status: 'Planned',
          created_by: profile?.id || null,
          updated_at: new Date().toISOString()
        }
      })

      // Always save to localStorage backup
      try {
        localStorage.setItem(`cbi_leave_plans_${selectedYear}`, JSON.stringify(plans))
      } catch (_) {}

      // Upsert to Supabase
      const { error: upsertErr } = await supabase
        .from('leave_plans')
        .upsert(recordsToUpsert, { onConflict: 'employee_id,year' })

      if (upsertErr) {
        console.warn('Database upsert warning (check table existence):', upsertErr.message)
        toast.success(`Plan saved locally for Year ${selectedYear}! (Cloud sync ready)`)
      } else {
        toast.success(`Annual leave plan saved successfully to database for ${recordsToUpsert.length} employees!`)
      }

      // Log plan update to immutable audit trail
      await logLeaveAuditEvent({
        action: 'Leave Planner Saved',
        actionType: 'planner',
        performedBy: profile?.full_name || profile?.email || 'Planner',
        performedByRole: profile?.role || 'user',
        status: 'Saved',
        details: `Saved annual leave plan allocations for ${recordsToUpsert.length} personnel for Year ${selectedYear}.`
      })

      setHasUnsavedChanges(false)
    } catch (err) {
      console.error('Save plan error:', err)
      toast.error('Failed to save plans: ' + err.message)
    } finally {
      setSaving(false)
    }
  }

  // ── 5. Export Plan to Excel Spreadsheet ────────────────────────────────────
  const handleExportPlanner = () => {
    if (!employees.length) {
      toast.error('No employee records available to export.')
      return
    }

    setExporting(true)
    try {
      const exportRows = filteredEmployees.map(emp => {
        const staffId = emp.staff_id || emp.full_name
        const entitled = calculateAnnualLeaveEntitlement(emp, selectedYear)
        const plan = plans[staffId] || { selectedMonths: [], monthAllocations: {}, notes: '', totalPlannedDays: 0 }
        const plannedDays = plan.totalPlannedDays || 0
        const remaining = Math.max(0, entitled - plannedDays)

        const row = {
          'Staff ID': staffId,
          'Employee Name': emp.full_name,
          'Department': emp.departments?.name || 'Department',
          'Origin': emp.native_status || 'Native',
          'DOE': emp.date_of_engagement || 'N/A',
          'Annual Entitled (Days)': entitled,
        }

        // Add each month's days
        MONTHS.forEach(m => {
          const days = plan.monthAllocations?.[m.num]
          row[m.short] = days && Number(days) > 0 ? `${days}d` : '—'
        })

        row['Total Planned (Days)'] = plannedDays
        row['Unplanned Balance (Days)'] = remaining
        row['Status'] = plannedDays === entitled ? 'Fully Planned' : plannedDays > entitled ? 'Exceeds' : 'Partial'
        row['Notes'] = plan.notes || ''

        return row
      })

      const worksheet = XLSX.utils.json_to_sheet(exportRows)
      worksheet['!cols'] = [
        { wch: 14 }, // Staff ID
        { wch: 24 }, // Name
        { wch: 20 }, // Department
        { wch: 14 }, // Origin
        { wch: 14 }, // DOE
        { wch: 14 }, // Entitled
        ...MONTHS.map(() => ({ wch: 8 })), // 12 months
        { wch: 14 }, // Total Planned
        { wch: 14 }, // Remaining
        { wch: 16 }, // Status
        { wch: 30 }  // Notes
      ]

      const workbook = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(workbook, worksheet, `Plan ${selectedYear}`)
      XLSX.writeFile(workbook, `CBI_Team_Annual_Leave_Plan_${selectedYear}.xlsx`)
      toast.success(`Exported team leave plan for Year ${selectedYear}!`)
    } catch (err) {
      console.error('Excel export error:', err)
      toast.error('Failed to export leave plan.')
    } finally {
      setExporting(false)
    }
  }

  // ── 5b. Dispatch Monthly Leave Planner Webhook Bundles ─────────────────────
  const handleSendMonthlyPlannerBundles = async () => {
    const monthObj = MONTHS.find(m => m.num === Number(reminderMonth))
    const monthKey = String(reminderMonth)

    const scheduledBundles = []
    for (const emp of employees) {
      const staffId = emp.staff_id || emp.full_name
      const plan = plans[staffId] || {}
      const alloc = plan.monthAllocations || {}
      const plannedDays = Number(alloc[monthKey] ?? alloc[Number(reminderMonth)] ?? 0)
      if (plannedDays > 0) {
        const customEnt = customBalances.find(
          b => b.employee_id === staffId && (!annualTypeId || b.leave_type_id === annualTypeId)
        )
        const entitled = customEnt && customEnt.entitled_days !== null && customEnt.entitled_days !== undefined
          ? Number(customEnt.entitled_days)
          : calculatePlannerAnnualEntitlement(emp, selectedYear)

        const approvedDays = approvedRequests
          .filter(r =>
            (!annualTypeId || r.leave_type_id === annualTypeId) &&
            (r.employee_id === staffId || r.employee_name === emp.full_name)
          )
          .reduce((sum, r) => sum + Number(r.total_days || 0), 0)

        const outstandingLeaveBalance = Math.max(0, Number((entitled - approvedDays).toFixed(2)))

        scheduledBundles.push({
          employee_name: emp.full_name,
          department: emp.departments?.name || '',
          rep_email: repsByDept[emp.department_id] || '',
          employee_email: emp.email || '',
          month: monthObj?.name || monthKey,
          month_number: Number(reminderMonth),
          year: selectedYear,
          planned_days: plannedDays,
          outstanding_leave_balance: outstandingLeaveBalance
        })
      }
    }

    if (scheduledBundles.length === 0) {
      toast(`No employees are scheduled for leave in ${monthObj?.name || 'this month'} ${selectedYear}.`, { icon: 'ℹ️' })
      return
    }

    setSendingReminders(true)
    try {
      const res = await sendLeavePlannerBundles(scheduledBundles, {
        month: monthObj?.name || monthKey,
        monthNumber: Number(reminderMonth),
        year: selectedYear
      })
      if (res.success) {
        toast.success(`Sent ${res.total} scheduled employee bundle(s) for ${monthObj?.name} ${selectedYear} to Make.com!`)
      } else {
        toast.error(`Failed to send ${monthObj?.name} ${selectedYear} bundles to Make.com.`)
      }
    } catch (err) {
      console.error('Planner reminder dispatch error:', err)
      toast.error('Failed to send monthly leave planner reminders.')
    } finally {
      setSendingReminders(false)
    }
  }

  const toggleScheduleDay = (day) => {
    setScheduleDays(prev =>
      prev.includes(day)
        ? prev.filter(d => d !== day)
        : [...prev, day].sort((a, b) => a - b)
    )
  }

  const handleSaveSchedule = async () => {
    if (scheduleEnabled && scheduleDays.length === 0) {
      toast.error('Please select at least one date of the month.')
      return
    }

    setSavingSchedule(true)
    const payload = {
      id: 'default',
      is_enabled: scheduleEnabled,
      days_of_month: scheduleDays,
      send_time: scheduleTime || '08:00',
      last_sent_at: null,
      updated_by: profile?.id || null,
      updated_at: new Date().toISOString()
    }

    try {
      localStorage.setItem('cbi_leave_planner_schedule', JSON.stringify(payload))
      localStorage.removeItem(`cbi_leave_planner_sent_${new Date().toISOString().slice(0, 10)}`)
    } catch (_) {}

    try {
      let savedOk = false
      const { error } = await supabase
        .from('leave_planner_reminder_settings')
        .upsert(payload, { onConflict: 'id' })

      if (!error) {
        savedOk = true
      } else {
        // Fallback through server API (uses service role to bypass client RLS)
        const { data: sessionData } = await supabase.auth.getSession()
        const token = sessionData?.session?.access_token
        if (token) {
          const apiRes = await fetch('/api/leave-planner-reminders', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`
            },
            body: JSON.stringify({ action: 'save_schedule', ...payload })
          })
          if (apiRes.ok) savedOk = true
        }
      }

      if (!savedOk) {
        toast.success('Schedule saved locally! (Run migration for cloud cron sync)')
      } else {
        toast.success(
          scheduleEnabled
            ? `Schedule saved: Day(s) ${scheduleDays.join(', ')} at ${scheduleTime} UTC.`
            : 'Automated monthly reminder schedule disabled.'
        )
      }
      setScheduleModalOpen(false)
    } catch (err) {
      console.error('Save schedule error:', err)
      toast.error('Failed to save schedule settings.')
    } finally {
      setSavingSchedule(false)
    }
  }

  const handleTestServerCron = async () => {
    setTestingCron(true)
    setCronTestResult(null)
    try {
      const { data: sessionData } = await supabase.auth.getSession()
      const token = sessionData?.session?.access_token
      const res = await fetch('/api/leave-planner-reminders', {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      })
      const json = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
      setCronTestResult(json)
    } catch (err) {
      setCronTestResult({ error: err.message })
    } finally {
      setTestingCron(false)
    }
  }

  // ── 6. Filter Employees ────────────────────────────────────────────────────
  const filteredEmployees = useMemo(() => {
    return employees.filter(emp => {
      if (searchTerm) {
        const q = searchTerm.toLowerCase()
        const matchName = (emp.full_name || '').toLowerCase().includes(q)
        const matchId = (emp.staff_id || '').toLowerCase().includes(q)
        if (!matchName && !matchId) return false
      }
      if (selectedDept !== 'All' && emp.department_id !== selectedDept) return false
      return true
    })
  }, [employees, searchTerm, selectedDept])

  // ── 7. Monthly Summary Counts (Supervisor Team Coverage Bar) ───────────────
  const monthlyCoverage = useMemo(() => {
    const counts = {}
    MONTHS.forEach(m => {
      counts[m.num] = {
        month: m,
        staffCount: 0,
        totalDays: 0,
        staffList: []
      }
    })

    filteredEmployees.forEach(emp => {
      const staffId = emp.staff_id || emp.full_name
      const plan = plans[staffId]
      if (plan && plan.monthAllocations) {
        Object.entries(plan.monthAllocations).forEach(([mStr, daysVal]) => {
          const mNum = Number(mStr)
          const daysNum = Number(daysVal || 0)
          if (counts[mNum] && daysNum > 0) {
            counts[mNum].staffCount += 1
            counts[mNum].totalDays += daysNum
            counts[mNum].staffList.push(`${emp.full_name} (${daysNum}d)`)
          }
        })
      }
    })

    return counts
  }, [filteredEmployees, plans])

  const userCanEdit = isAdmin(profile) || isRep(profile) || isSupervisor(profile)

  return (
    <div className="space-y-6 font-sans">
      {/* ── Top Header Bar ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-black text-[#1A1A1A] tracking-tight uppercase">
              Team Annual Leave Planner
            </h1>
            <span className="text-[11px] font-bold text-[#006939] bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200">
              Year {selectedYear}
            </span>
            {hasUnsavedChanges && (
              <span className="text-[11px] font-bold text-amber-700 bg-amber-50 px-2.5 py-0.5 rounded-full border border-amber-200 animate-pulse">
                Unsaved Changes
              </span>
            )}
          </div>
          <p className="text-gray-500 text-xs sm:text-sm mt-1">
            Indicate the number of leave days assigned for each month across team members. Plan coverage and avoid shift understaffing.
          </p>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          {/* Year selector */}
          <select
            value={selectedYear}
            onChange={(e) => setSelectedYear(Number(e.target.value))}
            className="px-3.5 py-2 rounded-xl bg-white border border-gray-200 text-xs font-bold text-gray-700 shadow-sm focus:outline-none focus:ring-2 focus:ring-[#006939] cursor-pointer"
          >
            {LEAVE_YEARS.map(yr => (
              <option key={yr} value={yr}>Year {yr}</option>
            ))}
          </select>

          {/* Export to Excel */}
          <button
            onClick={handleExportPlanner}
            disabled={exporting || loading}
            className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-white border border-gray-200 text-gray-700 hover:text-[#006939] hover:bg-gray-50 font-bold text-xs shadow-sm transition-all disabled:opacity-50"
            title="Export team annual leave schedule to Excel"
          >
            {exporting ? <Loader2 size={15} className="animate-spin" /> : <FileSpreadsheet size={15} className="text-emerald-700" />}
            <span>Export Roster</span>
          </button>

          {/* Send Monthly Planner Bundles to Make.com Webhook */}
          {(isAdmin(profile) || isSupervisor(profile)) && (
            <div className="flex items-center gap-1.5 bg-white border border-gray-200 rounded-xl px-2 py-1 shadow-sm">
              <select
                value={reminderMonth}
                onChange={(e) => setReminderMonth(Number(e.target.value))}
                className="text-xs font-bold text-gray-700 bg-transparent focus:outline-none px-1.5 py-1"
                title="Target month for leave planner webhook"
              >
                {MONTHS.map(m => (
                  <option key={m.num} value={m.num}>{m.short}</option>
                ))}
              </select>
              <button
                onClick={handleSendMonthlyPlannerBundles}
                disabled={sendingReminders || loading}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#006939] hover:bg-[#004D2A] text-white font-bold text-xs transition-all disabled:opacity-50"
                title="Send scheduled employees for this month to Make.com webhook"
              >
                {sendingReminders ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                <span>{sendingReminders ? 'Sending...' : 'Send Reminders'}</span>
              </button>
              {isAdmin(profile) && (
                <button
                  onClick={() => setScheduleModalOpen(true)}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-xs transition-all"
                  title={`Automated schedule: ${scheduleEnabled ? `Day(s) ${scheduleDays.join(', ')} at ${scheduleTime} UTC` : 'Disabled'}`}
                >
                  <Clock size={13} className="text-[#006939]" />
                  <span>Schedule</span>
                </button>
              )}
            </div>
          )}

          {/* Save Plan Button */}
          {userCanEdit && (
            <button
              onClick={handleSaveAllPlans}
              disabled={saving || loading || !hasUnsavedChanges}
              className={`flex items-center gap-2 px-4 py-2 rounded-xl font-bold text-xs shadow-sm transition-all active:scale-[0.98] ${
                hasUnsavedChanges
                  ? 'bg-[#006939] hover:bg-[#004D2A] text-white shadow-md'
                  : 'bg-gray-100 text-gray-400 cursor-not-allowed'
              }`}
              title="Save modified monthly leave allocations"
            >
              {saving ? (
                <>
                  <Loader2 size={15} className="animate-spin" />
                  <span>Saving...</span>
                </>
              ) : (
                <>
                  <Save size={15} className={hasUnsavedChanges ? "text-[#FDB913]" : ""} />
                  <span>Save Plan</span>
                </>
              )}
            </button>
          )}

          <button
            onClick={fetchPlannerData}
            className="p-2 rounded-xl bg-white border border-gray-200 text-gray-600 hover:text-[#006939] hover:bg-gray-50 shadow-sm transition-colors"
            title="Refresh"
          >
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* ── Monthly Staff Coverage Bar (Supervisor Team Overview) ── */}
      <div className="bg-white rounded-2xl border border-gray-200 p-5 shadow-sm space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-bold text-gray-700 uppercase tracking-wider">
            <Users size={16} className="text-[#006939]" />
            <span>Monthly Staff Coverage &amp; Schedule Density ({selectedYear})</span>
          </div>
          <span className="text-[11px] text-gray-400 font-medium">
            {filteredEmployees.length} Eligible CBI Staff in Roster
          </span>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 xl:grid-cols-12 gap-2">
          {MONTHS.map(m => {
            const data = monthlyCoverage[m.num] || { staffCount: 0, totalDays: 0, staffList: [] }
            const isHighDensity = data.staffCount >= 3

            return (
              <div
                key={m.num}
                className={`p-2.5 rounded-xl border transition-all text-center flex flex-col justify-between min-h-[74px] ${
                  isHighDensity
                    ? 'bg-amber-50/70 border-amber-300 shadow-xs'
                    : data.staffCount > 0
                    ? 'bg-emerald-50/50 border-emerald-200'
                    : 'bg-gray-50/60 border-gray-200'
                }`}
                title={data.staffList.length > 0 ? `Staff taking leave in ${m.name}:\n• ${data.staffList.join('\n• ')}` : `No staff scheduled in ${m.name}`}
              >
                <div className="flex items-center justify-between text-[11px] font-bold text-gray-600">
                  <span>{m.short}</span>
                  {isHighDensity && (
                    <span className="text-[10px] text-amber-600 font-black" title="High volume month">
                      ⚠️
                    </span>
                  )}
                </div>

                <div className="my-1">
                  <p className={`text-base font-black ${
                    isHighDensity ? 'text-amber-800' : data.staffCount > 0 ? 'text-[#006939]' : 'text-gray-400'
                  }`}>
                    {data.staffCount} <span className="text-[10px] font-semibold text-gray-400">staff</span>
                  </p>
                </div>

                <div className="text-[10px] text-gray-500 font-medium truncate">
                  {data.totalDays > 0 ? `${data.totalDays}d assigned` : 'None'}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {/* ── Filters Bar ── */}
      <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-sm flex flex-col md:flex-row items-center gap-3">
        <div className="relative flex-1 w-full">
          <Search size={16} className="absolute left-3.5 top-3 text-gray-400" />
          <input
            type="text"
            placeholder="Search employee by name or CBI staff ID..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pl-10 pr-3.5 py-2 border border-gray-300 rounded-xl text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-[#006939]"
          />
        </div>

        {isAdmin(profile) && (
          <div className="w-full md:w-auto">
            <select
              value={selectedDept}
              onChange={(e) => setSelectedDept(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-xl text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-[#006939] bg-white"
            >
              <option value="All">All Departments</option>
              {departments.map(d => (
                <option key={d.id} value={d.id}>{d.name}</option>
              ))}
            </select>
          </div>
        )}

        <div className="flex items-center gap-3 text-xs text-gray-500 shrink-0 self-end md:self-center">
          <div className="flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-md bg-[#006939] inline-block shadow-xs"></span>
            <span className="font-semibold text-gray-700">Days Assigned</span>
          </div>
          <div className="flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-md bg-gray-100 border border-gray-200 inline-block"></span>
            <span>Empty</span>
          </div>
        </div>
      </div>

      {/* ── Core Monthly Planner Matrix ── */}
      <div className="bg-white rounded-2xl border border-gray-200 shadow-sm overflow-hidden">
        {loading ? (
          <div className="p-16 text-center text-gray-500">
            <Loader2 size={36} className="animate-spin text-[#006939] mx-auto mb-3" />
            <p className="text-sm font-bold text-gray-700">Loading team annual leave roster...</p>
            <p className="text-xs text-gray-400 mt-1">Calculating employee entitlements and tenure rules</p>
          </div>
        ) : filteredEmployees.length === 0 ? (
          <div className="p-16 text-center text-gray-400 space-y-3">
            <CalendarRange size={48} className="mx-auto text-gray-300" />
            <h3 className="text-base font-bold text-gray-700">No Eligible CBI Employees Found</h3>
            <p className="text-xs text-gray-500 max-w-sm mx-auto">
              Only employees with a valid CBI staff ID (e.g. CBI/XXX) are displayed in the leave roster.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-gray-50/90 border-b border-gray-200 text-[10px] font-black text-gray-600 uppercase tracking-wider">
                  <th className="py-3 px-4 min-w-[210px] sticky left-0 bg-gray-50/95 z-20 shadow-xs">
                    Employee (CBI ID)
                  </th>
                  <th className="py-3 px-2 text-center min-w-[65px]">
                    Entitled
                  </th>
                  {MONTHS.map(m => (
                    <th key={m.num} className="py-3 px-1 text-center min-w-[52px]">
                      {m.short}
                    </th>
                  ))}
                  <th className="py-3 px-3 text-center min-w-[75px]">
                    Planned
                  </th>
                  <th className="py-3 px-3 text-center min-w-[110px]">
                    Allocation Status
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredEmployees.map((emp) => {
                  const staffId = emp.staff_id || emp.full_name
                  const entitled = calculatePlannerAnnualEntitlement(emp, selectedYear)
                  const isNonNative = emp.native_status?.toString().trim().toLowerCase() === 'non-native'
                  const baseDays = isNonNative ? 24 : 21
                  const parsedDoe = parseEngagementDate(emp.date_of_engagement)
                  const isProrated = parsedDoe?.year === selectedYear
                  const monthsToEndOfYear = isProrated ? Math.max(0, 12 - parsedDoe.month + 1) : 12
                  const tenureYears = getTenureYears(emp, selectedYear)
                  let bonusDays = 0
                  if (!isProrated) {
                    if (tenureYears === 3 || tenureYears === 4) bonusDays = 3
                    else if (tenureYears >= 5) bonusDays = 4
                  }

                  const plan = plans[staffId] || { selectedMonths: [], monthAllocations: {}, notes: '', totalPlannedDays: 0 }
                  const plannedDays = Number(Number(plan.totalPlannedDays || 0).toFixed(2))
                  const remaining = Number((entitled - plannedDays).toFixed(2))

                  return (
                    <tr key={emp.id} className="hover:bg-emerald-50/20 transition-colors group">
                      
                      {/* Employee Info Tile */}
                      <td className="py-2.5 px-4 sticky left-0 bg-white group-hover:bg-emerald-50/20 z-10 shadow-xs">
                        <div className="flex items-center justify-between gap-2 min-w-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="w-8 h-8 rounded-xl bg-[#006939]/10 text-[#006939] flex items-center justify-center font-bold text-xs shrink-0 border border-[#006939]/20">
                              {emp.full_name?.charAt(0)?.toUpperCase() || 'E'}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-bold text-gray-900 truncate">
                                  {emp.full_name}
                                </span>
                                <span className={`text-[9px] font-bold px-1.5 py-0.2 rounded-full border ${
                                  emp.native_status === 'Non-Native' 
                                    ? 'bg-purple-50 text-purple-700 border-purple-200' 
                                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                }`}>
                                  {emp.native_status || 'Native'}
                                </span>
                              </div>
                              <div className="flex items-center gap-1 text-[10px] text-gray-500 font-mono mt-0.5">
                                <span>ID: {emp.staff_id}</span>
                                {emp.departments?.name && (
                                  <>
                                    <span>•</span>
                                    <span className="truncate max-w-[85px]">{emp.departments.name}</span>
                                  </>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            {/* Quick Populate Button */}
                            {userCanEdit && (
                              <button
                                type="button"
                                onClick={() => handleOpenPopulateModal(emp)}
                                className="p-1.5 rounded-lg border border-emerald-300 bg-emerald-50 text-[#006939] hover:bg-[#006939] hover:text-white transition-colors"
                                title={`Quick-Populate full ${entitled} annual leave days for ${emp.full_name}`}
                              >
                                <Sparkles size={12} />
                              </button>
                            )}

                            {/* Notes Button */}
                            <button
                              type="button"
                              onClick={() => handleOpenNotesModal(emp)}
                              className={`p-1.5 rounded-lg border transition-colors ${
                                plan.notes
                                  ? 'bg-amber-50 text-amber-700 border-amber-300'
                                  : 'bg-gray-50 text-gray-400 border-gray-200 hover:text-gray-700 hover:bg-gray-100'
                              }`}
                              title={plan.notes ? `Note: "${plan.notes}" (click to edit)` : 'Add schedule note'}
                            >
                              <MessageSquare size={12} />
                            </button>
                          </div>
                        </div>
                      </td>

                      {/* Entitled Days */}
                      <td className="py-2.5 px-2 text-center">
                        <div className="inline-flex flex-col items-center justify-center">
                          <span className="inline-flex items-center justify-center px-2 py-1 rounded-lg bg-gray-100 text-gray-800 font-black text-xs">
                            {entitled}d
                          </span>
                          {isProrated ? (
                            <span 
                              className="block text-[8.5px] font-bold text-amber-700 mt-0.5 leading-tight" 
                              title={`Prorated for engagement in ${selectedYear}: ${monthsToEndOfYear} mos to year-end × ${isNonNative ? '2.0d' : '1.75d'}`}
                            >
                              Prorated ({monthsToEndOfYear}m)
                            </span>
                          ) : bonusDays > 0 ? (
                            <span 
                              className="block text-[8.5px] font-bold text-emerald-700 mt-0.5 leading-tight" 
                              title={`${baseDays}d base + ${bonusDays}d anniversary bonus (${tenureYears} yrs service)`}
                            >
                              +{bonusDays}d bonus
                            </span>
                          ) : (
                            <span className="block text-[8.5px] text-gray-400 mt-0.5 leading-tight">
                              {isNonNative ? '24d non-native' : '21d native'}
                            </span>
                          )}
                        </div>
                      </td>

                      {/* 12 Interactive Month Days Input Cells */}
                      {MONTHS.map(m => {
                        const days = plan.monthAllocations?.[m.num]
                        const hasDays = days !== undefined && days !== null && days !== '' && Number(days) > 0

                        return (
                          <td key={m.num} className="py-1.5 px-1 text-center">
                            <div className="relative inline-flex items-center justify-center">
                              <input
                                type="number"
                                min="0"
                                max="35"
                                step="any"
                                value={days !== undefined && days !== null ? days : ''}
                                onChange={(e) => handleUpdateMonthDays(emp, m.num, e.target.value)}
                                placeholder="—"
                                disabled={!userCanEdit}
                                className={`w-11 h-9 text-center rounded-xl text-xs transition-all outline-none ${
                                  hasDays
                                    ? 'bg-[#006939] text-white font-black shadow-sm border border-[#004D2A] focus:ring-2 focus:ring-[#FDB913] focus:bg-[#004D2A]'
                                    : 'bg-gray-50 text-gray-500 border border-gray-200 hover:border-emerald-400 focus:bg-white focus:text-gray-900 focus:border-[#006939] focus:ring-2 focus:ring-[#006939]/20'
                                }`}
                                title={`${m.name}: ${hasDays ? `${days} leave days assigned` : 'Enter days'}`}
                              />
                              {hasDays && (
                                <span className="absolute -top-1 -right-1 text-[8px] font-black text-white bg-amber-500 w-3.5 h-3.5 rounded-full flex items-center justify-center shadow-xs pointer-events-none">
                                  d
                                </span>
                              )}
                            </div>
                          </td>
                        )
                      })}

                      {/* Total Planned Days */}
                      <td className="py-2.5 px-3 text-center">
                        <span className={`font-black text-xs ${
                          plannedDays > entitled
                            ? 'text-rose-600'
                            : plannedDays === entitled
                            ? 'text-emerald-700'
                            : 'text-gray-700'
                        }`}>
                          {plannedDays} <span className="text-[10px] font-normal text-gray-400">days</span>
                        </span>
                      </td>

                      {/* Allocation Status Badge */}
                      <td className="py-2.5 px-3 text-center">
                        {plannedDays === entitled ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                            <CheckCircle2 size={11} />
                            <span>Fully Planned</span>
                          </span>
                        ) : plannedDays > entitled ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200" title={`Exceeds annual entitlement by ${plannedDays - entitled} days`}>
                            <AlertTriangle size={11} />
                            <span>+{plannedDays - entitled}d Over</span>
                          </span>
                        ) : plannedDays > 0 ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                            <span>{remaining}d left</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium bg-gray-100 text-gray-400 border border-gray-200">
                            Not Planned
                          </span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* Footer info banner */}
        <div className="p-3.5 bg-gray-50 border-t border-gray-200 flex flex-col sm:flex-row sm:items-center justify-between text-xs text-gray-500 gap-2">
          <div className="flex items-center gap-2">
            <Info size={14} className="text-[#006939] shrink-0" />
            <span>
              <strong>Tip:</strong> Rep Users can type the number of days directly in each month box (use Tab to move between months). Click the note icon to add travel or coverage notes.
            </span>
          </div>
          {hasUnsavedChanges && (
            <span className="font-bold text-amber-700">
              Remember to click "Save Plan" above to persist changes.
            </span>
          )}
        </div>
      </div>

      {/* ── Modal for Editing Employee Schedule Notes ── */}
      {editingEmployeeNotes && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 max-w-md w-full space-y-4 shadow-2xl border border-gray-200">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100">
              <div>
                <h3 className="font-black text-base text-gray-900">
                  {editingEmployeeNotes.full_name}
                </h3>
                <p className="text-xs text-gray-500">
                  Annual Leave Schedule Notes ({selectedYear})
                </p>
              </div>
              <button
                onClick={() => setEditingEmployeeNotes(null)}
                className="p-1.5 rounded-xl bg-gray-100 text-gray-500 hover:bg-gray-200"
              >
                <X size={16} />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="font-bold text-gray-700 block mb-1">
                  Schedule Notes / Special Arrangements
                </label>
                <textarea
                  rows="3"
                  value={notesText}
                  onChange={(e) => setNotesText(e.target.value)}
                  placeholder="e.g. Easter holiday travel, plant shutdown period, handover to relief staff..."
                  className="w-full px-3 py-2 border border-gray-300 rounded-xl text-xs focus:outline-none focus:ring-2 focus:ring-[#006939]"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-100">
              <button
                type="button"
                onClick={() => setEditingEmployeeNotes(null)}
                className="px-4 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveNotes}
                className="px-4 py-2 rounded-xl bg-[#006939] hover:bg-[#004D2A] text-white font-bold text-xs shadow-md"
              >
                Save Notes
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Modal for Quick-Populating Employee Annual Leave Days ── */}
      {populatingEmployee && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl p-6 max-w-md w-full space-y-4 shadow-2xl border border-gray-200">
            <div className="flex items-center justify-between pb-3 border-b border-gray-100">
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-xl bg-emerald-50 text-[#006939] border border-emerald-200">
                  <Sparkles size={18} />
                </div>
                <div>
                  <h3 className="font-black text-base text-gray-900">
                    Quick-Populate Leave Plan
                  </h3>
                  <p className="text-xs text-gray-500">
                    {populatingEmployee.full_name} ({selectedYear})
                  </p>
                </div>
              </div>
              <button
                onClick={() => setPopulatingEmployee(null)}
                className="p-1.5 rounded-xl bg-gray-100 text-gray-500 hover:bg-gray-200"
              >
                <X size={16} />
              </button>
            </div>

            {/* Formula Summary Box */}
            {(() => {
              const entitled = calculatePlannerAnnualEntitlement(populatingEmployee, selectedYear)
              const isNonNative = populatingEmployee.native_status?.toString().trim().toLowerCase() === 'non-native'
              const baseDays = isNonNative ? 24 : 21
              const parsedDoe = parseEngagementDate(populatingEmployee.date_of_engagement)
              const isProrated = parsedDoe?.year === selectedYear
              const monthsToEndOfYear = isProrated ? Math.max(0, 12 - parsedDoe.month + 1) : 12
              const monthlyRate = isNonNative ? 2.0 : 1.75
              const tenure = getTenureYears(populatingEmployee, selectedYear)
              let bonus = 0
              if (!isProrated) {
                if (tenure === 3 || tenure === 4) bonus = 3
                else if (tenure >= 5) bonus = 4
              }

              return (
                <div className="p-3 bg-emerald-50/70 border border-emerald-200 rounded-2xl text-xs space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-gray-700">Entitlement to Populate:</span>
                    <span className="font-black text-base text-[#006939]">{entitled} Days</span>
                  </div>
                  <div className="text-[11px] text-gray-600 space-y-0.5">
                    {isProrated ? (
                      <div className="text-amber-800 font-bold bg-amber-50 p-2 rounded-xl border border-amber-200">
                        • <strong>Prorated for New Hire:</strong> Joined {populatingEmployee.date_of_engagement} ({monthsToEndOfYear} months to year-end × {monthlyRate}d/mo = {entitled} days)
                      </div>
                    ) : (
                      <>
                        <p>• <strong>{baseDays} days base</strong> ({isNonNative ? 'Non-Native' : 'Native'})</p>
                        {bonus > 0 ? (
                          <span className="text-emerald-700 font-bold block mt-0.5">
                            • <strong>+{bonus} days anniversary bonus</strong> ({tenure} years of service)
                          </span>
                        ) : (
                          <span className="text-gray-400 block mt-0.5">
                            • Standard statutory entitlement ({tenure} yrs service)
                          </span>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )
            })()}

            {/* Distribution Mode */}
            <div className="space-y-3 text-xs">
              <label className="font-bold text-gray-700 block">
                How would you like to assign the days?
              </label>

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setPopulateMode('single')}
                  className={`p-2.5 rounded-xl border font-bold text-xs transition-all ${
                    populateMode === 'single'
                      ? 'bg-[#006939] text-white border-[#004D2A] shadow-sm'
                      : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100'
                  }`}
                >
                  Single Month
                </button>
                <button
                  type="button"
                  onClick={() => setPopulateMode('split')}
                  className={`p-2.5 rounded-xl border font-bold text-xs transition-all ${
                    populateMode === 'split'
                      ? 'bg-[#006939] text-white border-[#004D2A] shadow-sm'
                      : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100'
                  }`}
                >
                  Split Across 2 Months
                </button>
              </div>

              {populateMode === 'single' ? (
                <div>
                  <label className="font-bold text-gray-700 block mb-1">
                    Select Target Month
                  </label>
                  <select
                    value={populateMonth}
                    onChange={(e) => setPopulateMonth(Number(e.target.value))}
                    className="w-full px-3 py-2 border border-gray-300 rounded-xl text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-[#006939] bg-white"
                  >
                    {MONTHS.map(m => (
                      <option key={m.num} value={m.num}>{m.name}</option>
                    ))}
                  </select>
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="font-bold text-gray-700 block mb-1">Month 1</label>
                      <select
                        value={splitMonth1}
                        onChange={(e) => setSplitMonth1(Number(e.target.value))}
                        className="w-full px-2.5 py-2 border border-gray-300 rounded-xl text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-[#006939] bg-white"
                      >
                        {MONTHS.map(m => (
                          <option key={m.num} value={m.num}>{m.name}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="font-bold text-gray-700 block mb-1">Days</label>
                      <input
                        type="number"
                        min="1"
                        max="35"
                        value={splitDays1}
                        onChange={(e) => setSplitDays1(e.target.value)}
                        className="w-full px-2.5 py-2 border border-gray-300 rounded-xl text-xs font-bold focus:outline-none focus:ring-2 focus:ring-[#006939] bg-white text-center"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="font-bold text-gray-700 block mb-1">Month 2</label>
                      <select
                        value={splitMonth2}
                        onChange={(e) => setSplitMonth2(Number(e.target.value))}
                        className="w-full px-2.5 py-2 border border-gray-300 rounded-xl text-xs font-semibold focus:outline-none focus:ring-2 focus:ring-[#006939] bg-white"
                      >
                        {MONTHS.map(m => (
                          <option key={m.num} value={m.num}>{m.name}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="font-bold text-gray-700 block mb-1">Days</label>
                      <input
                        type="number"
                        min="1"
                        max="35"
                        value={splitDays2}
                        onChange={(e) => setSplitDays2(e.target.value)}
                        className="w-full px-2.5 py-2 border border-gray-300 rounded-xl text-xs font-bold focus:outline-none focus:ring-2 focus:ring-[#006939] bg-white text-center"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-100">
              <button
                type="button"
                onClick={() => setPopulatingEmployee(null)}
                className="px-4 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-xs"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleApplyPopulate}
                className="px-5 py-2 rounded-xl bg-[#006939] hover:bg-[#004D2A] text-white font-bold text-xs shadow-md flex items-center gap-1.5"
              >
                <Sparkles size={14} />
                <span>Apply to Plan</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Admin Schedule Settings Modal ── */}
      {scheduleModalOpen && isAdmin(profile) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs">
          <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 space-y-5 border border-gray-200">
            <div className="flex items-center justify-between border-b border-gray-100 pb-3">
              <div className="flex items-center gap-2">
                <Clock size={18} className="text-[#006939]" />
                <h3 className="text-sm font-extrabold text-gray-900">
                  Monthly Reminder Schedule
                </h3>
              </div>
              <button
                onClick={() => setScheduleModalOpen(false)}
                className="p-1 text-gray-400 hover:text-gray-600 rounded-lg"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-4 text-xs">
              <label className="flex items-center justify-between p-3 rounded-xl bg-gray-50 border border-gray-200 cursor-pointer">
                <div>
                  <p className="font-bold text-gray-800">Enable Automated Dispatch</p>
                  <p className="text-[11px] text-gray-500">Automatically send scheduled employee bundles each month.</p>
                </div>
                <input
                  type="checkbox"
                  checked={scheduleEnabled}
                  onChange={(e) => setScheduleEnabled(e.target.checked)}
                  className="w-4 h-4 accent-[#006939]"
                />
              </label>

              <div>
                <label className="font-bold text-gray-700 block mb-1.5">
                  Time of Day (UTC / GMT)
                </label>
                <input
                  type="time"
                  value={scheduleTime}
                  onChange={(e) => setScheduleTime(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 rounded-xl text-xs font-bold focus:outline-none focus:ring-2 focus:ring-[#006939]"
                />
                <p className="text-[11px] text-gray-400 mt-1">
                  Automated checks run automatically in the background (UTC/GMT) and dispatch at your scheduled time.
                </p>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <label className="font-bold text-gray-700">
                    Date(s) of Every Month ({scheduleDays.length} selected)
                  </label>
                  <button
                    type="button"
                    onClick={() => setScheduleDays([1, 15])}
                    className="text-[11px] font-bold text-[#006939] hover:underline"
                  >
                    Reset (1st &amp; 15th)
                  </button>
                </div>
                <div className="grid grid-cols-7 gap-1.5">
                  {Array.from({ length: 31 }, (_, i) => i + 1).map(day => {
                    const active = scheduleDays.includes(day)
                    return (
                      <button
                        key={day}
                        type="button"
                        onClick={() => toggleScheduleDay(day)}
                        className={`py-1.5 rounded-lg text-xs font-bold border transition-all ${
                          active
                            ? 'bg-[#006939] text-white border-[#006939] shadow-xs'
                            : 'bg-white text-gray-700 border-gray-200 hover:border-[#006939]/50'
                        }`}
                      >
                        {day}
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-2 border-t border-gray-100">
              <button
                type="button"
                onClick={handleTestServerCron}
                disabled={testingCron}
                className="px-3 py-2 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 font-bold text-xs flex items-center gap-1.5 disabled:opacity-50"
                title="Check server cron status and diagnostics"
              >
                {testingCron ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                <span>Check Cron</span>
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setScheduleModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveSchedule}
                  disabled={savingSchedule}
                  className="px-5 py-2 rounded-xl bg-[#006939] hover:bg-[#004D2A] text-white font-bold text-xs shadow-md flex items-center gap-1.5 disabled:opacity-50"
                >
                  {savingSchedule ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
                  <span>{savingSchedule ? 'Saving...' : 'Save Schedule'}</span>
                </button>
              </div>
            </div>

            {cronTestResult && (
              <div className="p-3 rounded-xl bg-gray-50 border border-gray-200 text-[11px] font-mono text-gray-700 space-y-1 overflow-x-auto">
                <div className="font-sans font-bold text-gray-800">Server Cron Check Result:</div>
                <pre className="whitespace-pre-wrap break-all">{JSON.stringify(cronTestResult, null, 2)}</pre>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export default TeamLeavePlannerPage
