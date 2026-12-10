import { bad } from '../core/errors.ts';
import { F, act, child, defineEntity } from '../core/meta.ts';

defineEntity({
  key: 'department', label: 'Department', module: 'hr', defaultSort: 'name:asc',
  fields: [F.str('name', { required: true, unique: true, search: true }), F.str('description', { span: 2 })],
});
defineEntity({
  key: 'employee', label: 'Employee', module: 'hr', title: ['code', 'name'], defaultSort: 'name:asc', statusField: 'status',
  numbering: { field: 'code', prefix: 'EMP', yearly: false, pad: 4 },
  fields: [
    F.str('code', { unique: true, search: true, label: 'Employee Code' }), F.str('name', { required: true, search: true }),
    F.str('email', { search: true }), F.str('phone'), F.ref('department_id', 'department', { filter: true }), F.str('designation'),
    F.ref('branch_id', 'branch', { filter: true }), F.ref('manager_id', 'employee', { label: 'Reports To' }),
    F.date('join_date'), F.enum('employment_type', ['Full-time', 'Part-time', 'Contract', 'Intern'], { default: 'Full-time' }),
    F.enum('status', ['Active', 'On Leave', 'Inactive'], { required: true, default: 'Active', filter: true }), F.ref('user_id', 'user', { label: 'Login Account' }),
    F.date('date_of_birth'), F.money('monthly_salary', { help: 'Base currency' }), F.int('annual_leave_days', { default: 21 }),
    F.text('address', { span: 2 }), F.str('emergency_contact', { span: 2 }),
  ],
  list: ['code', 'name', 'department_id', 'designation', 'branch_id', 'email', 'phone', 'join_date', 'status'],
  related: [{ label: 'Leave', entity: 'leave_request', fk: 'employee_id' }, { label: 'Expense Claims', entity: 'expense_claim', fk: 'employee_id' }],
});
defineEntity({
  key: 'leave_request', label: 'Leave Request', module: 'hr', title: ['leave_type'], statusField: 'status', lockedStatuses: ['Approved', 'Rejected'],
  fields: [
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.enum('leave_type', ['Annual', 'Sick', 'Casual', 'Unpaid', 'Maternity / Paternity', 'Other'], { required: true, default: 'Annual', filter: true }),
    F.date('from_date', { required: true }), F.date('to_date', { required: true }), F.int('days', { formula: 'days(from_date, to_date) + 1', total: true }),
    F.enum('status', ['Pending', 'Approved', 'Rejected'], { default: 'Pending', readOnly: true, filter: true }), F.text('reason', { span: 4 }),
  ],
  list: ['employee_id', 'leave_type', 'from_date', 'to_date', 'days', 'status'],
  actions: [
    act('approve', 'Approve', { from: ['Pending'], to: 'Approved', style: 'primary', level: 3 }),
    act('reject', 'Reject', { from: ['Pending'], to: 'Rejected', style: 'danger', level: 3 }),
  ],
  hooks: { beforeSave(_c, rec) { if (rec.from_date && rec.to_date && rec.to_date < rec.from_date) throw bad('To Date cannot be before From Date'); } },
});
defineEntity({
  key: 'expense_claim', label: 'Expense Claim', module: 'hr', title: ['number'], statusField: 'status', lockedStatuses: ['Submitted', 'Approved', 'Rejected', 'Paid'],
  numbering: { field: 'number', prefix: 'EXP' },
  fields: [
    F.str('number', { readOnly: true, search: true }), F.enum('status', ['Draft', 'Submitted', 'Approved', 'Rejected', 'Paid'], { default: 'Draft', readOnly: true, filter: true }),
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.date('claim_date', { required: true, default: '$today' }),
    F.ref('shipment_id', 'shipment', { label: 'Job (if rechargeable)' }), F.money('total', { agg: { child: 'lines', expr: 'amount' }, total: true }), F.text('notes', { span: 4 }),
  ],
  children: [child('lines', 'expense_claim_line', 'claim_id', 'Expenses')],
  list: ['number', 'claim_date', 'employee_id', 'shipment_id', 'total', 'status'],
  actions: [
    act('submit', 'Submit for Approval', { from: ['Draft'], to: 'Submitted', style: 'primary' }),
    act('approve', 'Approve', { from: ['Submitted'], to: 'Approved', style: 'primary', level: 3 }),
    act('reject', 'Reject', { from: ['Submitted'], to: 'Rejected', style: 'danger', level: 3 }),
    act('revise', 'Return to Draft', { from: ['Rejected'], to: 'Draft' }),
    act('paid', 'Mark Paid', { from: ['Approved'], to: 'Paid', level: 3 }),
  ],
  hooks: { actions: { submit(_c, rec) { if (!rec.children.lines.length) throw bad('Add at least one expense line'); } } },
});
defineEntity({
  key: 'expense_claim_line', label: 'Expense Line', module: 'hr', isChild: true, title: ['description'],
  fields: [
    F.ref('claim_id', 'expense_claim'), F.date('expense_date', { required: true, default: '$today', width: 130 }),
    F.enum('category', ['Travel', 'Fuel', 'Meals', 'Accommodation', 'Port / Customs Fees', 'Courier', 'Office Supplies', 'Other'], { required: true, default: 'Travel', width: 170 }),
    F.str('description', { required: true, width: 300 }), F.money('amount', { required: true, width: 130 }),
  ],
});
