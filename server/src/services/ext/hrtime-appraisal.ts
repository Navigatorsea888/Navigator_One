// Performance appraisal: cycles with deadlines, goals and KPIs with weights, competency ratings, self-assessment →
// manager assessment → calibration → final rating, the development plan, and the rating distribution / 9-box board.
// An appraisal is confidential: only HR reads it through the ordinary screens; the employee and their manager read
// and fill in their own parts through the routes at the end of this file.
import { LEVEL, createRecord, getRecord, patch, permLevel, runAction, updateRecord } from '../../core/crud.ts';
import { bad, conflict, forbidden, n, notFound, r2 } from '../../core/errors.ts';
import { F, act, addHooks, asSystem, child, defineEntity, entity, type Ctx } from '../../core/meta.ts';
import { addBoard, addEnsure, addRoutes, addTones } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { notify } from '../notify.ts';
import { employeeOf, employeeOfUser, settings, sqlDate, today } from './hrtime-core.ts';

export const RATINGS = ['Outstanding', 'Exceeds Expectations', 'Meets Expectations', 'Needs Improvement', 'Unsatisfactory'];
/** The rating an overall score suggests (HR may settle on another one at calibration). */
export const BANDS: [min: number, rating: string][] = [[95, 'Outstanding'], [85, 'Exceeds Expectations'], [70, 'Meets Expectations'], [50, 'Needs Improvement'], [0, 'Unsatisfactory']];
export const ratingFor = (score: number): string => BANDS.find(([min]) => score >= min)![1];
const NOT_YOURS = 'Only the employee, their manager and HR may read an appraisal';

// ---------- cycles ----------
defineEntity({
  key: 'hrt_appraisal_competency', label: 'Competency', module: 'hr', isChild: true, title: ['name'],
  fields: [F.ref('cycle_id', 'hrt_appraisal_cycle'), F.str('name', { required: true, label: 'Competency', width: 240 }), F.str('description', { label: 'What Good Looks Like', width: 480 })],
});
defineEntity({
  key: 'hrt_appraisal_cycle', label: 'Appraisal Cycle', module: 'hr', title: ['name'], statusField: 'status', lockedStatuses: ['Closed'], defaultSort: 'period_to:desc',
  list: ['name', 'period_from', 'period_to', 'department_id', 'status', 'self_deadline', 'manager_deadline', 'participants', 'finished'],
  fields: [
    F.str('name', { required: true, unique: true, search: true, span: 2 }), F.enum('status', ['Draft', 'Open', 'Calibration', 'Closed'], { default: 'Draft', readOnly: true, filter: true }),
    F.date('period_from', { required: true, label: 'Period From' }), F.date('period_to', { required: true, label: 'Period To' }),
    F.ref('department_id', 'department', { label: 'Participants: Department', help: 'Blank = every active employee takes part. Single appraisals can be added or removed after the cycle starts.' }),
    F.date('self_deadline', { required: true, label: 'Self-Assessment Due' }), F.date('manager_deadline', { required: true, label: 'Manager Assessment Due' }), F.date('calibration_date', { label: 'Calibration Meeting' }),
    F.num('goals_weight', { required: true, default: 70, label: 'Weight of Goals (%)' }), F.num('competency_weight', { required: true, default: 30, label: 'Weight of Competencies (%)' }),
    F.int('scale_max', { required: true, default: 5, label: 'Rating Scale (1 to …)' }),
    F.int('participants', { readOnly: true, label: 'Participants' }), F.int('finished', { readOnly: true, label: 'Final Ratings' }), F.text('notes', { span: 4 }),
  ],
  sections: [
    { title: 'Cycle', fields: ['name', 'status', 'period_from', 'period_to', 'department_id', 'participants', 'finished'] },
    { title: 'Deadlines', fields: ['self_deadline', 'manager_deadline', 'calibration_date'] },
    { title: 'How the Overall Score Is Worked Out', fields: ['goals_weight', 'competency_weight', 'scale_max', 'notes'] },
  ],
  children: [child('competencies', 'hrt_appraisal_competency', 'cycle_id', 'Competencies Rated')],
  related: [{ label: 'Appraisals', entity: 'hrt_appraisal', fk: 'cycle_id' }],
  actions: [
    act('launch', 'Start the Cycle', { from: ['Draft'], style: 'primary', level: 3, confirm: 'Create an appraisal for every participant and open the cycle?' }),
    act('calibrate', 'Start Calibration', { from: ['Open'], level: 3 }),
    act('close', 'Close the Cycle', { from: ['Calibration'], level: 3 }),
    act('reopen', 'Reopen', { from: ['Calibration', 'Closed'], level: 3 }),
  ],
  hooks: {
    async beforeSave(_ctx, rec, existing) {
      if (rec.period_to < rec.period_from) throw bad('Period To cannot be before Period From');
      if (rec.manager_deadline < rec.self_deadline) throw bad('The manager assessment cannot be due before the self-assessment');
      if (Math.abs(n(rec.goals_weight) + n(rec.competency_weight) - 100) > 0.001 || n(rec.goals_weight) < 0 || n(rec.competency_weight) < 0) throw bad('The weights of goals and competencies must add up to 100%');
      if (!(Number(rec.scale_max) >= 3 && Number(rec.scale_max) <= 10)) throw bad('The rating scale must end between 3 and 10');
      const names = (rec.children.competencies as any[]).map((c) => String(c.name ?? '').trim().toLowerCase());
      if (new Set(names).size !== names.length) throw bad('The same competency is listed twice');
      if (n(rec.competency_weight) > 0 && !names.length) throw bad('List the competencies to rate, or set their weight to 0%');
      if (existing && existing.status !== 'Draft' && (n(existing.goals_weight) !== n(rec.goals_weight) || existing.scale_max !== rec.scale_max)) throw conflict('The weights and the scale cannot be changed after the cycle has started');
    },
    async beforeDelete(ctx, existing) {
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_appraisal WHERE cycle_id = $1 LIMIT 1`, [existing.id])) throw conflict('This cycle has appraisals and cannot be deleted');
    },
    actions: {
      async launch(ctx, rec) {
        const emps = (await ctx.db.query(`SELECT id FROM employee WHERE status <> 'Inactive' AND ($1::int IS NULL OR department_id = $1) ORDER BY name`, [rec.department_id ?? null])).rows;
        if (!emps.length) throw bad('There are no active employees to appraise');
        let made = 0;
        for (const e of emps) {
          if (await ctx.db.one(`SELECT 1 AS x FROM hrt_appraisal WHERE cycle_id = $1 AND employee_id = $2`, [rec.id, e.id])) continue;
          await createRecord(asSystem(ctx), 'hrt_appraisal', { cycle_id: rec.id, employee_id: e.id });
          made++;
        }
        await patch(ctx, 'hrt_appraisal_cycle', rec.id, { status: 'Open' });
        await recountCycle(ctx.db, rec.id);
        return { message: `Cycle started: ${made} appraisal(s) created. Set each employee’s goals, then open them for self-assessment.` };
      },
      async calibrate(ctx, rec) {
        const open = (await ctx.db.query(`SELECT e.name FROM hrt_appraisal a JOIN employee e ON e.id = a.employee_id WHERE a.cycle_id = $1 AND a.status IN ('Goals', 'Self-Assessment', 'Manager Assessment') ORDER BY e.name`, [rec.id])).rows;
        if (open.length) throw bad(`${open.length} appraisal(s) are still waiting for the self- or manager assessment: ${open.slice(0, 5).map((o) => o.name).join(', ')}${open.length > 5 ? '…' : ''}. Finish or delete them first.`);
        await patch(ctx, 'hrt_appraisal_cycle', rec.id, { status: 'Calibration' });
        return { message: 'Calibration started. Review the rating distribution, then confirm each final rating.' };
      },
      async close(ctx, rec) {
        const open = n((await ctx.db.one(`SELECT count(*)::int AS c FROM hrt_appraisal WHERE cycle_id = $1 AND status <> 'Final'`, [rec.id]))?.c);
        if (open) throw bad(`${open} appraisal(s) have no final rating yet`);
        await patch(ctx, 'hrt_appraisal_cycle', rec.id, { status: 'Closed' });
        return { message: 'Cycle closed' };
      },
      async reopen(ctx, rec) { await patch(ctx, 'hrt_appraisal_cycle', rec.id, { status: rec.status === 'Closed' ? 'Calibration' : 'Open' }); return { message: 'Cycle reopened' }; },
    },
  },
});
async function recountCycle(db: Db, cycleId: number | null | undefined) {
  if (!cycleId) return;
  await db.query(`UPDATE hrt_appraisal_cycle SET participants = (SELECT count(*) FROM hrt_appraisal WHERE cycle_id = $1), finished = (SELECT count(*) FROM hrt_appraisal WHERE cycle_id = $1 AND status = 'Final') WHERE id = $1`, [cycleId]);
}

// ---------- the appraisal ----------
defineEntity({
  key: 'hrt_appraisal_goal', label: 'Goal', module: 'hr', isChild: true, title: ['goal'],
  fields: [
    F.ref('appraisal_id', 'hrt_appraisal'), F.str('goal', { required: true, label: 'Goal or KPI', width: 280 }), F.str('measure', { label: 'Measured By', width: 160 }),
    F.num('weight', { required: true, label: 'Weight %', width: 90 }), F.num('target', { required: true, label: 'Target', width: 100 }), F.num('actual', { label: 'Actual', width: 100 }),
    F.bool('lower_is_better', { default: false, label: 'Lower Is Better', width: 110, help: 'For measures such as days to deliver or number of errors' }),
    F.num('score', { readOnly: true, label: 'Score %', width: 90 }), F.str('self_comment', { label: 'Employee’s Comment', width: 240 }), F.str('manager_comment', { label: 'Manager’s Comment', width: 240 }),
  ],
});
defineEntity({
  key: 'hrt_appraisal_rating', label: 'Competency Rating', module: 'hr', isChild: true, title: ['competency'],
  fields: [
    F.ref('appraisal_id', 'hrt_appraisal'), F.str('competency', { required: true, width: 240 }), F.int('self_rating', { label: 'Self Rating', width: 110 }), F.int('manager_rating', { label: 'Manager Rating', width: 130 }),
    F.str('comment', { label: 'Manager’s Comment', width: 360 }),
  ],
});
defineEntity({
  key: 'hrt_appraisal_dev', label: 'Development Action', module: 'hr', isChild: true, title: ['action'],
  fields: [
    F.ref('appraisal_id', 'hrt_appraisal'), F.str('action', { required: true, label: 'Development Action', width: 320 }), F.date('by_date', { label: 'By', width: 130 }),
    F.str('support', { label: 'Support Needed', width: 240 }), F.enum('progress', ['Planned', 'In Progress', 'Done'], { default: 'Planned', width: 130 }),
  ],
});
defineEntity({
  key: 'hrt_appraisal', label: 'Appraisal', module: 'hr', title: ['name'], statusField: 'status', lockedStatuses: ['Final'], defaultSort: 'id:desc',
  list: ['employee_id', 'department_id', 'cycle_id', 'manager_id', 'status', 'goals_score', 'competency_score', 'overall_score', 'suggested_rating', 'final_rating', 'potential'],
  fields: [
    F.str('name', { readOnly: true, hidden: true }), F.ref('cycle_id', 'hrt_appraisal_cycle', { required: true, filter: true, label: 'Appraisal Cycle', refFilter: { status__in: 'Draft,Open,Calibration' } }),
    F.ref('employee_id', 'employee', { required: true, search: true, filter: true }), F.ref('manager_id', 'employee', { label: 'Appraising Manager', help: 'Blank = the person the employee reports to' }),
    F.ref('department_id', 'department', { readOnly: true, filter: true }),
    F.enum('status', ['Goals', 'Self-Assessment', 'Manager Assessment', 'Calibration', 'Final'], { default: 'Goals', readOnly: true, filter: true }),
    F.num('goals_score', { readOnly: true, label: 'Goals Score %' }), F.num('competency_score', { readOnly: true, label: 'Competency Score %' }), F.num('overall_score', { readOnly: true, label: 'Overall Score %' }),
    F.str('suggested_rating', { readOnly: true, label: 'Rating the Score Suggests' }), F.enum('final_rating', RATINGS, { label: 'Final Rating', filter: true, help: 'Settled at calibration. Blank = the rating the score suggests.' }),
    F.enum('potential', ['High', 'Medium', 'Low'], { label: 'Potential', help: 'For the 9-box board: how far the employee could grow. Not shown to the employee.' }),
    F.text('self_summary', { span: 4, label: 'Employee’s Summary' }), F.text('manager_summary', { span: 4, label: 'Manager’s Summary' }), F.text('calibration_notes', { span: 4, label: 'Calibration Notes', help: 'Not shown to the employee' }),
    F.datetime('self_submitted_at', { readOnly: true, label: 'Self-Assessment Sent' }), F.datetime('manager_submitted_at', { readOnly: true, label: 'Manager Assessment Sent' }),
    F.datetime('finalised_at', { readOnly: true, label: 'Final Rating Confirmed' }), F.ref('finalised_by_id', 'user', { readOnly: true, label: 'Confirmed By' }),
  ],
  sections: [
    { title: 'Appraisal', fields: ['cycle_id', 'employee_id', 'manager_id', 'department_id', 'status'] },
    { title: 'Result', fields: ['goals_score', 'competency_score', 'overall_score', 'suggested_rating', 'final_rating', 'potential'] },
    { title: 'Summaries', fields: ['self_summary', 'manager_summary', 'calibration_notes'] },
    { title: 'Steps', fields: ['self_submitted_at', 'manager_submitted_at', 'finalised_at', 'finalised_by_id'] },
  ],
  children: [
    child('goals', 'hrt_appraisal_goal', 'appraisal_id', 'Goals and KPIs'), child('ratings', 'hrt_appraisal_rating', 'appraisal_id', 'Competencies'),
    child('development', 'hrt_appraisal_dev', 'appraisal_id', 'Development Plan'),
  ],
  views: [{ key: 'calibration', label: 'In calibration', filter: { status: 'Calibration' } }, { key: 'final', label: 'Final', filter: { status: 'Final' } }],
  actions: [
    act('start_self', 'Open for Self-Assessment', { from: ['Goals'], style: 'primary' }),
    act('submit_self', 'Submit Self-Assessment', { from: ['Self-Assessment'], style: 'primary' }),
    act('submit_manager', 'Submit Manager Assessment', { from: ['Manager Assessment'], style: 'primary' }),
    act('finalise', 'Confirm Final Rating', { from: ['Calibration'], style: 'primary', level: 3 }),
    act('reopen', 'Return to Manager', { from: ['Calibration', 'Final'], level: 3 }),
  ],
  hooks: {
    async beforeSave(ctx, rec, existing) {
      const emp = await employeeOf(ctx.db, rec.employee_id), cycle = rec.cycle_id ? await ctx.db.one(`SELECT * FROM hrt_appraisal_cycle WHERE id = $1`, [rec.cycle_id]) : null;
      if (!emp || !cycle) return;
      if (existing && (existing.employee_id !== rec.employee_id || existing.cycle_id !== rec.cycle_id)) throw bad('The employee and the cycle of an appraisal cannot be changed');
      if (!existing && cycle.status === 'Closed') throw conflict(`${cycle.name} is closed`);
      if (await ctx.db.one(`SELECT 1 AS x FROM hrt_appraisal WHERE cycle_id = $1 AND employee_id = $2 AND id <> $3`, [rec.cycle_id, rec.employee_id, existing?.id ?? 0])) throw conflict(`${emp.name} already has an appraisal in ${cycle.name}`);
      if (!rec.manager_id) rec.manager_id = emp.manager_id ?? null;
      if (rec.manager_id === rec.employee_id) throw bad('An employee cannot be their own appraising manager');
      rec.name = `${emp.name} — ${cycle.name}`; rec.department_id = emp.department_id ?? null;
      const ratings: any[] = rec.children.ratings, goals: any[] = rec.children.goals, max = Number(cycle.scale_max ?? 5);
      // a new appraisal starts with the competencies of its cycle
      if (!existing && !ratings.length) for (const c of (await ctx.db.query(`SELECT name FROM hrt_appraisal_competency WHERE cycle_id = $1 ORDER BY id`, [cycle.id])).rows) ratings.push({ competency: c.name, self_rating: null, manager_rating: null, comment: null });
      const cap = n((await settings(ctx.db)).kpi_cap_pct) || 120;
      goals.forEach((g, i) => {
        const at = `Goals and KPIs line ${i + 1}`;
        if (!(n(g.weight) > 0)) throw bad(`${at}: enter a weight above zero`);
        if (!(n(g.target) > 0)) throw bad(`${at}: enter a target above zero`);
        if (g.actual != null && n(g.actual) < 0) throw bad(`${at}: the actual cannot be negative`);
        g.score = g.actual == null ? null : r2(Math.min(cap, g.lower_is_better ? (n(g.actual) > 0 ? (n(g.target) / n(g.actual)) * 100 : cap) : (n(g.actual) / n(g.target)) * 100));
      });
      ratings.forEach((r, i) => {
        for (const k of ['self_rating', 'manager_rating']) if (r[k] != null && !(Number(r[k]) >= 1 && Number(r[k]) <= max)) throw bad(`Competencies line ${i + 1}: rate from 1 to ${max}`);
      });
      const weight = goals.reduce((s, g) => s + n(g.weight), 0);
      if (goals.length && rec.status !== 'Goals' && Math.abs(weight - 100) > 0.001) throw bad(`The weights of the goals add up to ${r2(weight)}%, not 100%`);
      const scored = goals.filter((g) => g.score != null), rated = ratings.filter((r) => r.manager_rating != null);
      rec.goals_score = scored.length === goals.length && goals.length ? r2(goals.reduce((s, g) => s + n(g.weight) * n(g.score), 0) / weight) : null;
      rec.competency_score = rated.length === ratings.length && ratings.length ? r2((rated.reduce((s, r) => s + Number(r.manager_rating), 0) / rated.length / max) * 100) : null;
      const gw = n(cycle.goals_weight), cw = n(cycle.competency_weight);
      // a part with nothing to score (no competencies, or no goals) hands its weight to the other part
      const parts = [[gw, goals.length ? rec.goals_score : undefined], [cw, ratings.length ? rec.competency_score : undefined]].filter(([w, v]) => v !== undefined && n(w) > 0) as [number, number | null][];
      rec.overall_score = parts.length && parts.every(([, v]) => v != null) ? r2(parts.reduce((s, [w, v]) => s + w * n(v), 0) / parts.reduce((s, [w]) => s + w, 0)) : null;
      rec.suggested_rating = rec.overall_score == null ? null : ratingFor(rec.overall_score);
    },
    async afterSave(ctx, rec) { await recountCycle(ctx.db, rec.cycle_id); },
    async afterDelete(ctx, existing) { await recountCycle(ctx.db, existing.cycle_id); },
    actions: {
      async start_self(ctx, rec) {
        const goals: any[] = rec.children.goals;
        if (!goals.length) throw bad('Add at least one goal or KPI with its weight and target');
        const weight = goals.reduce((s, g) => s + n(g.weight), 0);
        if (Math.abs(weight - 100) > 0.001) throw bad(`The weights of the goals add up to ${r2(weight)}%, not 100%`);
        await patch(ctx, 'hrt_appraisal', rec.id, { status: 'Self-Assessment' });
        const emp = await employeeOf(ctx.db, rec.employee_id), cycle = await ctx.db.one(`SELECT name, self_deadline FROM hrt_appraisal_cycle WHERE id = $1`, [rec.cycle_id]);
        await notify(ctx, [emp?.user_id], { title: `Your self-assessment is open: ${cycle?.name}`, body: `Please complete it by ${sqlDate(cycle?.self_deadline)}. Open My HR Page to see your goals.` });
        return { message: 'Opened for self-assessment' };
      },
      async submit_self(ctx, rec) {
        const missing = (rec.children.ratings as any[]).filter((r) => r.self_rating == null).length;
        if (missing) throw bad(`Rate yourself on every competency: ${missing} still to rate`);
        await patch(ctx, 'hrt_appraisal', rec.id, { status: 'Manager Assessment', self_submitted_at: new Date().toISOString() });
        const mgr = await employeeOf(ctx.db, rec.manager_id);
        await notify(ctx, [mgr?.user_id], { title: `Self-assessment received: ${rec.employee_id__label}`, body: 'The appraisal is waiting for your assessment. Open My HR Page to see it.' });
        return { message: 'Self-assessment submitted. The appraisal is now with the manager.' };
      },
      async submit_manager(ctx, rec) {
        const noActual = (rec.children.goals as any[]).filter((g) => g.actual == null).length, noRating = (rec.children.ratings as any[]).filter((r) => r.manager_rating == null).length;
        if (noActual) throw bad(`Enter the actual result of every goal: ${noActual} still to enter`);
        if (noRating) throw bad(`Rate every competency: ${noRating} still to rate`);
        await patch(ctx, 'hrt_appraisal', rec.id, { status: 'Calibration', manager_submitted_at: new Date().toISOString() });
        return { message: `Manager assessment submitted: overall score ${rec.overall_score}%, which suggests ${rec.suggested_rating}. The appraisal is now with HR for calibration.` };
      },
      async finalise(ctx, rec) {
        const rating = rec.final_rating || rec.suggested_rating;
        if (!rating) throw bad('There is no score yet to base a rating on');
        await patch(ctx, 'hrt_appraisal', rec.id, { status: 'Final', final_rating: rating, finalised_at: new Date().toISOString(), finalised_by_id: ctx.user.id || null });
        await recountCycle(ctx.db, rec.cycle_id);
        const emp = await employeeOf(ctx.db, rec.employee_id);
        await notify(ctx, [emp?.user_id], { title: `Your appraisal is final: ${rating}`, body: 'Open My HR Page to read it and your development plan.' });
        return { message: `Final rating confirmed: ${rating}` };
      },
      async reopen(ctx, rec) {
        await patch(ctx, 'hrt_appraisal', rec.id, { status: 'Manager Assessment', finalised_at: null, finalised_by_id: null });
        await recountCycle(ctx.db, rec.cycle_id);
        return { message: 'Returned to the manager' };
      },
    },
  },
});
addTones({ Goals: 'gray', 'Self-Assessment': 'blue', 'Manager Assessment': 'amber', Calibration: 'amber', Final: 'green', Outstanding: 'green', 'Exceeds Expectations': 'teal', 'Meets Expectations': 'blue', 'Needs Improvement': 'amber', Unsatisfactory: 'red' });

// ---------- who may read ----------
// The ordinary screens are for HR alone: a role that only views the HR module (Management, Finance) is not given
// the appraisals. An administrator can still grant a role the appraisals by hand ("entity:hrt_appraisal": 1).
const HIDDEN = ['entity:hrt_appraisal'];
addEnsure('hr time: appraisals are confidential', async (db) => {
  for (const k of HIDDEN) {
    await db.query(`UPDATE roles SET permissions = permissions || jsonb_build_object($1::text, 0)
      WHERE NOT coalesce(is_portal, false) AND NOT (permissions ? $1) AND coalesce((permissions->>'hr')::int, (permissions->>'*')::int, 0) = 1`, [k]);
  }
});
addHooks('role', {
  beforeSave(_ctx, rec) {
    const p = rec.permissions ?? {};
    if (!rec.is_portal && (p.hr ?? p['*'] ?? 0) === 1) for (const k of HIDDEN) if (p[k] === undefined) p[k] = 0;
  },
});

/** How the signed-in user stands to an appraisal: HR (reads it on the ordinary screens), the employee, the manager — or nobody. */
export async function standing(ctx: Ctx, a: { employee_id: number; manager_id: number | null }): Promise<'hr' | 'employee' | 'manager' | null> {
  if (ctx.system || (!ctx.user.is_portal && permLevel(ctx.user, entity('hrt_appraisal')) >= LEVEL.read)) return 'hr';
  if (ctx.user.is_portal) return null;
  const me = await employeeOfUser(ctx.db, ctx.user.id);
  return !me ? null : me.id === a.employee_id ? 'employee' : me.id === a.manager_id ? 'manager' : null;
}
/** What a reader is given. The employee does not see the manager's side before the rating is final, and never the potential or the calibration notes. */
export function viewFor(rec: any, as: 'hr' | 'employee' | 'manager'): any {
  const open = as !== 'employee' || rec.status === 'Final';
  const out: any = {
    id: rec.id, cycle: rec.cycle_id__label, employee: rec.employee_id__label, manager: rec.manager_id__label ?? null, status: rec.status, viewing_as: as === 'hr' ? 'HR' : as === 'employee' ? 'Employee' : 'Manager',
    self_summary: rec.self_summary ?? null, self_submitted_at: rec.self_submitted_at ?? null,
    goals: (rec.children.goals as any[]).map((g) => ({ id: g.id, goal: g.goal, measure: g.measure, weight: g.weight, target: g.target, lower_is_better: !!g.lower_is_better, actual: g.actual, self_comment: g.self_comment, ...(open ? { score: g.score, manager_comment: g.manager_comment } : {}) })),
    ratings: (rec.children.ratings as any[]).map((r) => ({ id: r.id, competency: r.competency, self_rating: r.self_rating, ...(open ? { manager_rating: r.manager_rating, comment: r.comment } : {}) })),
    development: open ? (rec.children.development as any[]).map((d) => ({ id: d.id, action: d.action, by_date: d.by_date, support: d.support, progress: d.progress })) : [],
  };
  if (open) Object.assign(out, { goals_score: rec.goals_score, competency_score: rec.competency_score, overall_score: rec.overall_score, suggested_rating: rec.suggested_rating, final_rating: rec.final_rating ?? null, manager_summary: rec.manager_summary ?? null, manager_submitted_at: rec.manager_submitted_at ?? null });
  if (as !== 'employee') Object.assign(out, { potential: rec.potential ?? null, calibration_notes: rec.calibration_notes ?? null });
  return out;
}
const idOf = (v: any): number => { const id = Number(v); if (!Number.isInteger(id) || id <= 0) throw notFound('Appraisal'); return id; };
async function openFor(ctx: Ctx, id: number): Promise<{ rec: any; as: 'hr' | 'employee' | 'manager' }> {
  const row = await ctx.db.one(`SELECT id, employee_id, manager_id FROM hrt_appraisal WHERE id = $1`, [id]);
  if (!row) throw notFound('Appraisal');
  const as = await standing(ctx, row);
  if (!as) throw forbidden(NOT_YOURS);
  return { rec: await getRecord(asSystem(ctx), 'hrt_appraisal', id), as };
}
const text = (v: any, max = 4000): string | null => (v == null || v === '' ? null : String(v).slice(0, max));
const numOrNull = (v: any, what: string): number | null => { if (v == null || v === '') return null; const x = Number(v); if (!Number.isFinite(x)) throw bad(`${what} must be a number`); return x; };
/** Lay the reader's own columns over the stored lines; a line that is not of this appraisal is refused. */
function overlay(rows: any[], sent: any, fields: Record<string, (v: any) => any>, what: string): any[] {
  if (sent == null) return rows;
  if (!Array.isArray(sent)) throw bad(`Send ${what} as a list`);
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const s of sent) {
    const row = byId.get(Number(s?.id));
    if (!row) throw bad(`A line of ${what} does not belong to this appraisal`);
    for (const [k, clean] of Object.entries(fields)) if (Object.prototype.hasOwnProperty.call(s, k)) row[k] = clean(s[k]);
  }
  return rows;
}

addRoutes((app, db) => {
  // the signed-in person's own appraisals and those of the people they appraise
  app.get('/api/hrtime/appraisals/mine', async (req) => {
    if (req.ctx.user.is_portal) throw forbidden();
    const me = await employeeOfUser(db, req.ctx.user.id);
    if (!me) return { employee: null, own: [], team: [] };
    const rows = (await db.query(
      `SELECT a.id, a.employee_id, a.status, e.name AS employee, c.name AS cycle, c.self_deadline, c.manager_deadline, CASE WHEN a.status = 'Final' OR a.employee_id <> $1 THEN a.final_rating END AS final_rating
         FROM hrt_appraisal a JOIN employee e ON e.id = a.employee_id JOIN hrt_appraisal_cycle c ON c.id = a.cycle_id WHERE a.employee_id = $1 OR a.manager_id = $1 ORDER BY c.period_to DESC, e.name`, [me.id])).rows
      .map((r) => ({ ...r, self_deadline: sqlDate(r.self_deadline), manager_deadline: sqlDate(r.manager_deadline) }));
    return { employee: me.name, own: rows.filter((r) => r.employee_id === me.id), team: rows.filter((r) => r.employee_id !== me.id) };
  });
  app.get('/api/hrtime/appraisals/:id', async (req) => {
    const { rec, as } = await openFor(req.ctx, idOf((req.params as any).id));
    return viewFor(rec, as);
  });
  // the employee's part: comments on the goals, self-ratings and a summary; "submit" passes it to the manager
  app.post('/api/hrtime/appraisals/:id/self', async (req) => {
    const id = idOf((req.params as any).id), body = (req.body ?? {}) as any;
    return db.tx(async (tx) => {
      const ctx = { ...req.ctx, db: tx };
      const { rec, as } = await openFor(ctx, id);
      if (as !== 'employee') throw forbidden('Only the employee can fill in the self-assessment');
      if (rec.status !== 'Self-Assessment') throw conflict(rec.status === 'Goals' ? 'The appraisal is not open for self-assessment yet' : 'The self-assessment has already been submitted');
      const sys = asSystem(ctx);
      await updateRecord(sys, 'hrt_appraisal', id, {
        self_summary: Object.prototype.hasOwnProperty.call(body, 'self_summary') ? text(body.self_summary) : rec.self_summary,
        children: {
          goals: overlay(rec.children.goals, body.goals, { actual: (v) => numOrNull(v, 'The actual result'), self_comment: (v) => text(v, 500) }, 'goals'),
          ratings: overlay(rec.children.ratings, body.ratings, { self_rating: (v) => numOrNull(v, 'The rating') }, 'ratings'),
        },
      });
      const done = body.submit ? await runAction(sys, 'hrt_appraisal', id, 'submit_self') : null;
      return { ...viewFor(await getRecord(sys, 'hrt_appraisal', id), 'employee'), message: done?.message ?? 'Saved' };
    });
  });
  // the manager's part: actual results, ratings, comments, the summary and the development plan; "submit" passes it to HR
  app.post('/api/hrtime/appraisals/:id/manager', async (req) => {
    const id = idOf((req.params as any).id), body = (req.body ?? {}) as any;
    return db.tx(async (tx) => {
      const ctx = { ...req.ctx, db: tx };
      const { rec, as } = await openFor(ctx, id);
      if (as !== 'manager') throw forbidden('Only the appraising manager can fill in the manager assessment');
      if (rec.status !== 'Manager Assessment') throw conflict(rec.status === 'Goals' || rec.status === 'Self-Assessment' ? 'The employee has not submitted the self-assessment yet' : 'The manager assessment has already been submitted');
      const sys = asSystem(ctx);
      const input: any = {
        manager_summary: Object.prototype.hasOwnProperty.call(body, 'manager_summary') ? text(body.manager_summary) : rec.manager_summary,
        potential: Object.prototype.hasOwnProperty.call(body, 'potential') ? body.potential || null : rec.potential,
        children: {
          goals: overlay(rec.children.goals, body.goals, { actual: (v) => numOrNull(v, 'The actual result'), manager_comment: (v) => text(v, 500) }, 'goals'),
          ratings: overlay(rec.children.ratings, body.ratings, { manager_rating: (v) => numOrNull(v, 'The rating'), comment: (v) => text(v, 500) }, 'ratings'),
        },
      };
      if (body.development != null) {
        if (!Array.isArray(body.development) || body.development.length > 30) throw bad('Send the development plan as a list of up to 30 actions');
        const own = new Set((rec.children.development as any[]).map((d) => d.id));
        input.children.development = body.development.map((d: any) => ({ ...(own.has(Number(d?.id)) ? { id: Number(d.id) } : {}), action: text(d?.action, 300), by_date: d?.by_date || null, support: text(d?.support, 300), progress: d?.progress || 'Planned' }));
      }
      await updateRecord(sys, 'hrt_appraisal', id, input);
      const done = body.submit ? await runAction(sys, 'hrt_appraisal', id, 'submit_manager') : null;
      return { ...viewFor(await getRecord(sys, 'hrt_appraisal', id), 'manager'), message: done?.message ?? 'Saved' };
    });
  });
});

// ---------- rating distribution and the 9-box ----------
const BOX: Record<string, string> = {
  'High:High': 'Star', 'High:Medium': 'High Performer', 'High:Low': 'Trusted Professional', 'Medium:High': 'Growth Employee', 'Medium:Medium': 'Core Player', 'Medium:Low': 'Effective',
  'Low:High': 'Rough Diamond', 'Low:Medium': 'Inconsistent Player', 'Low:Low': 'Underperformer',
};
/** Performance for the 9-box: the top two ratings are high, "meets" is medium, the rest low. */
const performanceOf = (rating: string | null): 'High' | 'Medium' | 'Low' | null => (!rating ? null : RATINGS.indexOf(rating) <= 1 ? 'High' : rating === 'Meets Expectations' ? 'Medium' : 'Low');

addBoard({
  key: 'hrt_nine_box', label: 'Appraisal Results', module: 'hr', entity: 'hrt_appraisal', description: 'Progress of an appraisal cycle, the distribution of ratings and the 9-box of performance against potential.',
  params: [{ name: 'cycle_id', label: 'Appraisal Cycle', type: 'ref', ref: 'hrt_appraisal_cycle' }, { name: 'department_id', label: 'Department', type: 'ref', ref: 'department' }],
  async run(ctx, p) {
    const cycle = p.cycle_id ? await ctx.db.one(`SELECT * FROM hrt_appraisal_cycle WHERE id = $1`, [p.cycle_id]) : await ctx.db.one(`SELECT * FROM hrt_appraisal_cycle WHERE status <> 'Draft' ORDER BY period_to DESC, id DESC LIMIT 1`);
    if (!cycle) return { note: 'No appraisal cycle has been started yet.', tiles: [{ label: 'Appraisal Cycles', value: 0, format: 'number', to: '/e/hrt_appraisal_cycle' }] };
    const rows = (await ctx.db.query(
      `SELECT a.id, a.status, a.overall_score, a.goals_score, a.competency_score, a.suggested_rating, a.final_rating, a.potential, e.name AS employee, coalesce(d.name, 'No Department') AS department, m.name AS manager
         FROM hrt_appraisal a JOIN employee e ON e.id = a.employee_id LEFT JOIN department d ON d.id = a.department_id LEFT JOIN employee m ON m.id = a.manager_id
        WHERE a.cycle_id = $1 AND ($2::int IS NULL OR a.department_id = $2) ORDER BY a.overall_score DESC NULLS LAST, e.name`, [cycle.id, p.department_id ?? null])).rows;
    const rated = rows.map((r) => ({ ...r, rating: r.final_rating ?? r.suggested_rating ?? null }));
    const scored = rated.filter((r) => r.overall_score != null);
    const stage = (s: string) => rows.filter((r) => r.status === s).length;
    const late = today() > sqlDate(cycle.manager_deadline)! ? rows.filter((r) => ['Goals', 'Self-Assessment', 'Manager Assessment'].includes(r.status)).length : today() > sqlDate(cycle.self_deadline)! ? rows.filter((r) => ['Goals', 'Self-Assessment'].includes(r.status)).length : 0;
    const box: any[] = (['High', 'Medium', 'Low'] as const).map((pot) => {
      const row: any = { potential: `${pot} potential` };
      for (const perf of ['Low', 'Medium', 'High'] as const) {
        const who = rated.filter((r) => r.potential === pot && performanceOf(r.rating) === perf);
        row[perf.toLowerCase()] = `${BOX[`${perf}:${pot}`]} (${who.length})${who.length ? `: ${who.map((w) => w.employee).join(', ')}` : ''}`;
      }
      return row;
    });
    return {
      tiles: [
        { label: 'Appraisals', value: rows.length, format: 'number', hint: cycle.name, to: `/e/hrt_appraisal?f.cycle_id=${cycle.id}` },
        { label: 'Waiting for the Employee', value: stage('Goals') + stage('Self-Assessment'), format: 'number', hint: `Due ${sqlDate(cycle.self_deadline)}` },
        { label: 'Waiting for the Manager', value: stage('Manager Assessment'), format: 'number', hint: `Due ${sqlDate(cycle.manager_deadline)}` },
        { label: 'In Calibration', value: stage('Calibration'), format: 'number', to: `/e/hrt_appraisal?f.cycle_id=${cycle.id}&f.status=Calibration` },
        { label: 'Final', value: stage('Final'), format: 'number', tone: rows.length && stage('Final') === rows.length ? 'good' : undefined },
        { label: 'Past the Deadline', value: late, format: 'number', tone: late ? 'bad' : 'good' },
        { label: 'Average Overall Score', value: scored.length ? r2(scored.reduce((s, r) => s + n(r.overall_score), 0) / scored.length) : null, format: 'percent' },
      ],
      bars: [{ title: 'Rating Distribution', sub: 'Final rating where confirmed, otherwise the rating the score suggests', format: 'number', rows: RATINGS.map((r) => ({ label: r, value: rated.filter((x) => x.rating === r).length })) }],
      tables: [
        { title: '9-Box: Performance Against Potential', sub: 'Performance comes from the rating; potential is set on the appraisal by the manager or HR',
          columns: [{ key: 'potential', label: '' }, { key: 'low', label: 'Low Performance' }, { key: 'medium', label: 'Medium Performance' }, { key: 'high', label: 'High Performance' }], rows: box },
        { title: `Appraisals in ${cycle.name}`, columns: [{ key: 'employee', label: 'Employee' }, { key: 'department', label: 'Department' }, { key: 'manager', label: 'Manager' }, { key: 'status', label: 'Step', type: 'status' },
          { key: 'goals_score', label: 'Goals %', type: 'number' }, { key: 'competency_score', label: 'Competencies %', type: 'number' }, { key: 'overall_score', label: 'Overall %', type: 'number' },
          { key: 'rating', label: 'Rating', type: 'status' }, { key: 'potential', label: 'Potential' }], rows: rated.map((r) => ({ ...r, _link: { entity: 'hrt_appraisal', id: r.id } })), empty: 'No appraisals in this cycle' },
      ],
      note: `Overall score = goals ${n(cycle.goals_weight)}% + competencies ${n(cycle.competency_weight)}%. Ratings suggested by the score: ${BANDS.map(([min, r]) => `${r} from ${min}%`).join(', ')}.`,
    };
  },
});
