// Release notes ("What's New") and the user academy: courses and lessons, each user's progress, a short quiz,
// the certificate, and the two boards. The lessons that come with the application are written against its real
// menus and buttons.
import { moduleLevel } from '../../../../shared/types.ts';
import { createRecord, getRecord, patch } from '../../core/crud.ts';
import { bad, forbidden, n, r2, today } from '../../core/errors.ts';
import { asSystem, type Ctx } from '../../core/meta.ts';
import type { BoardResult } from '../../core/registry.ts';
import type { Db } from '../../db/adapter.ts';
import { date, esc, page } from '../../print/documents.ts';
import { notify } from '../notify.ts';

export const DEPARTMENTS = ['General', 'Sales', 'Operations', 'Finance', 'Customs', 'Warehouse', 'HR', 'Administration', 'Customer Support'];
export const VIDEO = 'video/Navigator-One-Walkthrough.mp4';
const nowIso = () => new Date().toISOString();

// ---------- releases ----------
/** The version in use: that of the newest published release. */
export async function currentVersion(db: Db): Promise<{ version: string; date: string | null; title: string | null } | null> {
  const r = await db.one(`SELECT version_name AS version, release_date, title FROM plat_release WHERE status = 'Published' ORDER BY release_date DESC, id DESC LIMIT 1`);
  return r ? { version: r.version, date: r.release_date ? String(r.release_date).slice(0, 10) : null, title: r.title ?? null } : null;
}
export async function unreadReleases(db: Db, userId: number): Promise<number> {
  return n((await db.one(`SELECT count(*)::int AS c FROM plat_release r WHERE r.status = 'Published' AND NOT EXISTS (SELECT 1 FROM plat_release_seen s WHERE s.release_id = r.id AND s.user_id = $1)`, [userId]))?.c);
}
export async function whatsNewBoard(ctx: Ctx): Promise<BoardResult> {
  const db = ctx.db, me = ctx.user.id;
  const releases = (await db.query(`SELECT r.*, EXISTS (SELECT 1 FROM plat_release_seen s WHERE s.release_id = r.id AND s.user_id = $1) AS seen FROM plat_release r WHERE r.status = 'Published' ORDER BY r.release_date DESC, r.id DESC LIMIT 12`, [me])).rows;
  const unread = await unreadReleases(db, me);
  const items = releases.length ? (await db.query(`SELECT i.*, l.title AS lesson FROM plat_release_item i LEFT JOIN plat_lesson l ON l.id = i.lesson_id WHERE i.release_id = ANY($1) ORDER BY i.release_id, CASE i.kind WHEN 'New' THEN 1 WHEN 'Improved' THEN 2 ELSE 3 END, i.id`, [releases.map((r) => r.id)])).rows : [];
  const latest = releases[0];
  const out: BoardResult = {
    tiles: [
      { label: 'Current Version', value: latest?.version_name ?? 'Not set', format: 'text', hint: latest?.title ?? 'No release has been published yet' },
      { label: 'Released On', value: latest?.release_date ? date(latest.release_date) : '—', format: 'text' },
      { label: 'New for You', value: unread, format: 'number', hint: unread ? 'marked “New” below' : 'you have read every release', tone: unread ? 'warn' : 'good' },
    ],
    tables: releases.map((r) => ({
      title: `Version ${r.version_name}${r.title ? ` — ${r.title}` : ''}${r.seen ? '' : ' · New'}`, sub: [r.release_date ? date(r.release_date) : '', r.highlights].filter(Boolean).join(' · '),
      columns: [{ key: 'kind', label: 'Kind', type: 'status' as const }, { key: 'area', label: 'Area' }, { key: 'description', label: 'What Changed' }, { key: 'lesson', label: 'Lesson in the Academy' }],
      rows: items.filter((i) => i.release_id === r.id).map((i) => ({ kind: i.kind, area: i.area, description: i.description, lesson: i.lesson ?? '', _link: i.lesson_id ? { entity: 'plat_lesson', id: i.lesson_id } : undefined })),
      empty: 'No details were written for this release.',
    })),
    note: releases.length ? 'The newest release is shown first. A row with a lesson opens that lesson in the Academy.' : 'Nothing has been published yet. Administrators write release notes under Releases (/e/plat_release).',
  };
  // what has been shown counts as read
  for (const r of releases) if (!r.seen) await db.query(`INSERT INTO plat_release_seen (user_id, release_id, seen_at) SELECT $1, $2, now() WHERE NOT EXISTS (SELECT 1 FROM plat_release_seen WHERE user_id = $1 AND release_id = $2)`, [me, r.id]);
  return out;
}

// ---------- progress ----------
const courseState = async (db: Db, userId: number, courseId: number) => {
  const s = await db.one(`SELECT count(*)::int AS lessons, count(p.id) FILTER (WHERE p.status = 'Completed')::int AS done, coalesce(sum(l.minutes), 0)::int AS minutes
      FROM plat_lesson l LEFT JOIN plat_progress p ON p.lesson_id = l.id AND p.user_id = $1 WHERE l.course_id = $2 AND coalesce(l.active, true)`, [userId, courseId]);
  const questions = n((await db.one(`SELECT count(*)::int AS c FROM plat_quiz_question WHERE course_id = $1 AND correct IS NOT NULL`, [courseId]))?.c);
  const best = await db.one(`SELECT max(score_pct) AS score, bool_or(passed) AS passed FROM plat_quiz_attempt WHERE user_id = $1 AND course_id = $2 AND status = 'Submitted'`, [userId, courseId]);
  return { lessons: n(s?.lessons), done: n(s?.done), minutes: n(s?.minutes), questions, passed: !!best?.passed, score: best?.score == null ? null : n(best.score) };
};
/** Give the certificate once every lesson of the course is completed and, when the course has a quiz, the quiz is passed. */
export async function issueCertificate(ctx: Ctx, userId: number, courseId: number): Promise<any | null> {
  const st = await courseState(ctx.db, userId, courseId);
  if (!st.lessons || st.done < st.lessons || (st.questions > 0 && !st.passed)) return null;
  const have = await ctx.db.one(`SELECT id, number FROM plat_certificate WHERE user_id = $1 AND course_id = $2`, [userId, courseId]);
  if (have) return have;
  const cert = await createRecord({ ...asSystem(ctx), quiet: true }, 'plat_certificate', { user_id: userId, course_id: courseId, issued_on: today(), score_pct: st.questions ? st.score : null, minutes: st.minutes });
  await notify(ctx, [userId], { title: `Certificate ${cert.number} is ready`, body: 'You completed the course. Open the certificate and choose Print.', entity: 'plat_certificate', recordId: cert.id });
  return cert;
}
async function mark(ctx: Ctx, lesson: any, status: 'Started' | 'Completed') {
  const p = await ctx.db.one(`SELECT id, status FROM plat_progress WHERE user_id = $1 AND lesson_id = $2`, [ctx.user.id, lesson.id]);
  if (!p) await ctx.db.query(`INSERT INTO plat_progress (user_id, lesson_id, status, started_at, completed_at, created_by) VALUES ($1, $2, $3, $4, $5, $1)`, [ctx.user.id, lesson.id, status, nowIso(), status === 'Completed' ? nowIso() : null]);
  else if (status === 'Completed' && p.status !== 'Completed') await ctx.db.query(`UPDATE plat_progress SET status = 'Completed', completed_at = $1, updated_at = now() WHERE id = $2`, [nowIso(), p.id]);
}
export const lessonActions = {
  async start(ctx: Ctx, rec: any) {
    if (!ctx.user.id) throw bad('Sign in as yourself to follow a lesson');
    await mark(ctx, rec, 'Started');
    return { message: `Started. Follow the steps${rec.screen_path ? ` — the screen is at ${rec.screen_path}` : ''}, then choose Mark as Completed.` };
  },
  async complete(ctx: Ctx, rec: any) {
    if (!ctx.user.id) throw bad('Sign in as yourself to follow a lesson');
    await mark(ctx, rec, 'Completed');
    const st = await courseState(ctx.db, ctx.user.id, rec.course_id);
    const cert = await issueCertificate(ctx, ctx.user.id, rec.course_id);
    const tail = cert ? ` Your certificate ${cert.number} is ready.` : st.done >= st.lessons && st.questions ? ' Now take the quiz on the course to earn the certificate.' : '';
    return { message: `Lesson completed — ${st.done} of ${st.lessons} in this course.${tail}`, ...(cert ? { redirect: { entity: 'plat_certificate', id: cert.id } } : {}) };
  },
};

// ---------- quiz ----------
export const LETTERS = ['A', 'B', 'C', 'D'];
export const courseActions = {
  /** Open a quiz sheet for the person: the questions of the course, without the right answers. */
  async take_quiz(ctx: Ctx, rec: any) {
    if (!ctx.user.id) throw bad('Sign in as yourself to take a quiz');
    const open = await ctx.db.one(`SELECT id FROM plat_quiz_attempt WHERE user_id = $1 AND course_id = $2 AND status = 'In Progress' ORDER BY id DESC LIMIT 1`, [ctx.user.id, rec.id]);
    if (open) return { message: 'Your quiz is open — answer every question, save, then choose Submit Answers.', redirect: { entity: 'plat_quiz_attempt', id: open.id } };
    const qs = (await ctx.db.query(`SELECT * FROM plat_quiz_question WHERE course_id = $1 AND correct IS NOT NULL ORDER BY coalesce(seq, 0), id`, [rec.id])).rows;
    if (!qs.length) throw bad('This course has no quiz');
    const a = await createRecord({ ...asSystem(ctx), quiet: true }, 'plat_quiz_attempt', {
      user_id: ctx.user.id, course_id: rec.id, status: 'In Progress', pass_mark: rec.pass_mark ?? 80,
      children: { answers: qs.map((x, i) => ({ question_id: x.id, seq: i + 1, question: x.question, options: LETTERS.map((l) => (x[`option_${l.toLowerCase()}`] ? `${l}) ${x[`option_${l.toLowerCase()}`]}` : '')).filter(Boolean).join('\n') })) },
    });
    return { message: `Quiz ${a.number} opened: choose an answer for each of the ${qs.length} questions, save, then choose Submit Answers.`, redirect: { entity: 'plat_quiz_attempt', id: a.id } };
  },
};
export async function courseBeforeSave(ctx: Ctx, rec: any) {
  if (!ctx.system && moduleLevel(ctx.user.permissions, 'admin') < 2) throw forbidden('Courses and lessons are written by administrators');
  if (rec.pass_mark != null && (n(rec.pass_mark) < 1 || n(rec.pass_mark) > 100)) throw bad('The pass mark is a percentage from 1 to 100');
  for (const [i, x] of (rec.children?.questions ?? []).entries()) {
    // the right answer is typed once and then kept out of sight
    if (x.set_correct) {
      if (!x[`option_${String(x.set_correct).toLowerCase()}`]) throw bad(`Quiz question ${i + 1}: the right answer ${x.set_correct} has no text`);
      x.correct = x.set_correct; x.set_correct = null;
    }
    if (!x.option_a || !x.option_b) throw bad(`Quiz question ${i + 1}: give at least answers A and B`);
    if (!x.correct) throw bad(`Quiz question ${i + 1}: choose the right answer`);
    x.answer_set = true;
  }
}
export function adminOnly(what: string) { return (ctx: Ctx) => { if (!ctx.system && moduleLevel(ctx.user.permissions, 'admin') < 2) throw forbidden(`${what} are written by administrators`); }; }
export function attemptBeforeSave(ctx: Ctx, rec: any, existing: any | null) {
  if (ctx.system) return;
  if (!existing) throw forbidden('A quiz is opened from its course: choose Take the Quiz there');
  if (existing.user_id !== ctx.user.id) throw forbidden('This quiz belongs to someone else');
  // only the answers can be changed, and only on the questions that were asked
  const given = new Map<number, any>((rec.children.answers as any[]).filter((r) => r.id).map((r) => [r.id, r.answer]));
  rec.children.answers = (existing.children.answers as any[]).map((r) => ({ ...r, answer: given.has(r.id) ? given.get(r.id) : r.answer }));
  for (const k of ['user_id', 'course_id', 'status', 'score_pct', 'passed', 'pass_mark', 'submitted_at']) rec[k] = existing[k];
}
export const attemptActions = {
  async submit(ctx: Ctx, rec: any) {
    if (!ctx.system && rec.user_id !== ctx.user.id) throw forbidden('This quiz belongs to someone else');
    const answers: any[] = rec.children.answers ?? [];
    const open = answers.filter((a) => !a.answer).length;
    if (open) throw bad(`Answer every question first — ${open} still ${open === 1 ? 'has' : 'have'} no answer`);
    const right = new Map<number, string>((await ctx.db.query(`SELECT id, correct FROM plat_quiz_question WHERE course_id = $1`, [rec.course_id])).rows.map((r) => [r.id, r.correct]));
    const good = answers.filter((a) => right.get(a.question_id) === a.answer).length;
    const score = r2((good / answers.length) * 100), mark = n(rec.pass_mark) || 80, passed = score >= mark;
    await patch(ctx, 'plat_quiz_attempt', rec.id, { status: 'Submitted', score_pct: score, passed, submitted_at: nowIso() });
    const cert = passed ? await issueCertificate(ctx, rec.user_id, rec.course_id) : null;
    return {
      message: passed ? `You scored ${score}% (${good} of ${answers.length}) — passed.${cert ? ` Your certificate ${cert.number} is ready.` : ' Complete every lesson of the course to receive the certificate.'}`
        : `You scored ${score}% (${good} of ${answers.length}). The pass mark is ${mark}%. You can take the quiz again from the course.`,
      ...(cert ? { redirect: { entity: 'plat_certificate', id: cert.id } } : {}),
    };
  },
};

// ---------- certificate ----------
export async function certificateDoc(ctx: Ctx, id: number): Promise<string> {
  const c = await getRecord(ctx, 'plat_certificate', id);
  if (!ctx.system && c.user_id !== ctx.user.id && moduleLevel(ctx.user.permissions, 'admin') < 1 && moduleLevel(ctx.user.permissions, 'hr') < 1) throw forbidden('This certificate belongs to someone else');
  const course = await ctx.db.one(`SELECT name, department, summary FROM plat_course WHERE id = $1`, [c.course_id]);
  const lessons = (await ctx.db.query(`SELECT title FROM plat_lesson WHERE course_id = $1 AND coalesce(active, true) ORDER BY coalesce(seq, 0), id`, [c.course_id])).rows;
  const body = `<div style="text-align:center;padding:26px 10px 8px">
<div class="lbl">This is to certify that</div><div style="font-size:26px;font-weight:700;margin:8px 0 14px">${esc(c.user_id__label)}</div>
<div class="lbl">has completed the course</div><div style="font-size:20px;font-weight:700;margin:8px 0 4px">${esc(course?.name)}</div>
<div class="muted">${esc(course?.department ?? '')}${c.minutes ? ` · about ${esc(c.minutes)} minutes of lessons` : ''}${c.score_pct != null ? ` · quiz score ${esc(c.score_pct)}%` : ''}</div>
<div style="margin:16px 0 4px">Issued on <strong>${date(c.issued_on)}</strong></div></div>
<div class="note"><strong>Lessons completed</strong>\n${lessons.map((l, i) => `${i + 1}. ${esc(l.title)}`).join('\n')}</div>
<div class="sign"><div>Learner</div><div>Training Co-ordinator</div></div>`;
  return page(ctx, 'Certificate of Completion', c.number, body);
}

// ---------- the academy board ----------
export async function academyBoard(ctx: Ctx, p: Record<string, any>): Promise<BoardResult> {
  const db = ctx.db, me = ctx.user.id;
  const dept: string | null = p.department && p.department !== 'All' ? p.department : null;
  // managers of the academy (administrators and HR) see every course; everyone else the courses for all and those meant for their own role
  const everyone = moduleLevel(ctx.user.permissions, 'admin') >= 2 || moduleLevel(ctx.user.permissions, 'hr') >= 2;
  const lessons = (await db.query(`SELECT l.id, l.title, l.minutes, l.seq, c.id AS course_id, c.name AS course, c.department, coalesce(pr.status, 'Not Started') AS status
      FROM plat_lesson l JOIN plat_course c ON c.id = l.course_id LEFT JOIN plat_progress pr ON pr.lesson_id = l.id AND pr.user_id = $1
      WHERE coalesce(l.active, true) AND coalesce(c.active, true) AND ($2::text IS NULL OR c.department = $2) AND ($3 OR c.role_id IS NULL OR c.role_id = (SELECT role_id FROM users WHERE id = $1))
      ORDER BY c.department, c.name, coalesce(l.seq, 0), l.id`, [me, dept, everyone])).rows;
  const done = lessons.filter((l) => l.status === 'Completed');
  const left = lessons.filter((l) => l.status !== 'Completed').reduce((t, l) => t + n(l.minutes), 0);
  const certs = n((await db.one(`SELECT count(*)::int AS c FROM plat_certificate WHERE user_id = $1`, [me]))?.c);
  const pct = (a: number, b: number) => (b ? r2((a / b) * 100) : null);
  const groups = new Map<string, { department: string; courses: Set<number>; lessons: number; minutes: number; done: number }>();
  for (const l of lessons) {
    if (!groups.has(l.department)) groups.set(l.department, { department: l.department, courses: new Set(), lessons: 0, minutes: 0, done: 0 });
    const g = groups.get(l.department)!;
    g.courses.add(l.course_id); g.lessons++; g.minutes += n(l.minutes); if (l.status === 'Completed') g.done++;
  }
  const tiles: BoardResult['tiles'] = [
    { label: 'My Lessons Completed', value: `${done.length} of ${lessons.length}`, format: 'text', tone: lessons.length && done.length === lessons.length ? 'good' : undefined },
    { label: 'Minutes Still to Learn', value: left, format: 'number' },
    { label: 'My Certificates', value: certs, format: 'number', to: '/e/plat_certificate?view=mine' },
  ];
  const tables: NonNullable<BoardResult['tables']> = [
    { title: 'My Learning', sub: 'Open a lesson, follow its steps in the application, then choose Mark as Completed.', empty: 'No lessons yet.',
      columns: [{ key: 'course', label: 'Course' }, { key: 'title', label: 'Lesson' }, { key: 'department', label: 'Department' }, { key: 'minutes', label: 'Minutes', type: 'int' }, { key: 'status', label: 'My Progress', type: 'status' }],
      rows: lessons.map((l) => ({ course: l.course, title: l.title, department: l.department, minutes: l.minutes, status: l.status, _link: { entity: 'plat_lesson', id: l.id } })) },
    { title: 'By Department', columns: [{ key: 'department', label: 'Department' }, { key: 'courses', label: 'Courses', type: 'int' }, { key: 'lessons', label: 'Lessons', type: 'int' }, { key: 'minutes', label: 'Minutes', type: 'int' }, { key: 'done', label: 'Completed by Me', type: 'int' }, { key: 'pct', label: 'My Completion %', type: 'percent' }],
      rows: [...groups.values()].map((g) => ({ department: g.department, courses: g.courses.size, lessons: g.lessons, minutes: g.minutes, done: g.done, pct: pct(g.done, g.lessons), _link: `/board/plat_academy?department=${encodeURIComponent(g.department)}` })) },
  ];
  // managers see the people who report to them; administrators and HR see everyone
  const team = everyone
    ? (await db.query(`SELECT u.id, u.name, d.name AS department FROM users u JOIN roles r ON r.id = u.role_id LEFT JOIN employee e ON e.user_id = u.id LEFT JOIN department d ON d.id = e.department_id
        WHERE coalesce(u.active, true) AND NOT coalesce(r.is_portal, false) ORDER BY u.name`)).rows
    : (await db.query(`SELECT u.id, u.name, d.name AS department FROM employee m JOIN employee e ON e.manager_id = m.id JOIN users u ON u.id = e.user_id LEFT JOIN department d ON d.id = e.department_id
        WHERE m.user_id = $1 AND coalesce(u.active, true) ORDER BY u.name`, [me])).rows;
  if (team.length) {
    const ids = team.map((t) => t.id), lessonIds = lessons.map((l) => l.id);
    const prog = new Map<number, number>((await db.query(`SELECT user_id, count(*)::int AS c FROM plat_progress WHERE status = 'Completed' AND user_id = ANY($1) AND lesson_id = ANY($2) GROUP BY user_id`, [ids, lessonIds])).rows.map((r) => [r.user_id, r.c]));
    const cc = new Map<number, number>((await db.query(`SELECT user_id, count(*)::int AS c FROM plat_certificate WHERE user_id = ANY($1) GROUP BY user_id`, [ids])).rows.map((r) => [r.user_id, r.c]));
    const rows = team.map((t) => ({ name: t.name, department: t.department ?? '', done: prog.get(t.id) ?? 0, lessons: lessons.length, pct: pct(prog.get(t.id) ?? 0, lessons.length) ?? 0, certificates: cc.get(t.id) ?? 0 }));
    const all = pct(rows.reduce((t, r) => t + r.done, 0), rows.length * lessons.length);
    tiles.push({ label: everyone ? 'All Staff Completion' : 'My Team’s Completion', value: all, format: 'percent', hint: `${rows.length} ${rows.length === 1 ? 'person' : 'people'}`, tone: all == null ? undefined : all >= 80 ? 'good' : all >= 40 ? 'warn' : 'bad' });
    tables.push({ title: everyone ? 'All Staff' : 'My Team', sub: 'Lessons completed out of those shown above.',
      columns: [{ key: 'name', label: 'Person' }, { key: 'department', label: 'Department' }, { key: 'done', label: 'Completed', type: 'int' }, { key: 'lessons', label: 'Lessons', type: 'int' }, { key: 'pct', label: 'Completion %', type: 'percent' }, { key: 'certificates', label: 'Certificates', type: 'int' }],
      rows: rows.sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name)) });
  }
  return { tiles, tables, note: `A course with a quiz gives its certificate once every lesson is completed and the quiz is passed: open the course (/e/plat_course) and choose Take the Quiz. The recorded walkthrough is the file ${VIDEO} in the installation folder.` };
}

// ---------- what comes with the application ----------
interface SeedLesson { title: string; summary: string; steps: string[]; minutes: number; screen?: string; at?: string }
interface SeedCourse { name: string; department: string; summary: string; lessons: SeedLesson[]; quiz?: [question: string, a: string, b: string, c: string, right: string][] }
export const COURSES: SeedCourse[] = [
  { name: 'Getting Started', department: 'General', summary: 'Signing in, finding your way around and keeping your account safe.', lessons: [
    { title: 'Sign in and find your way around', minutes: 5, screen: '/', at: '0:21', summary: 'The sign-in page, the menu on the left and the search box at the top.', steps: [
      'Open the address of Navigator One in your browser. Type your e-mail address and password and press Sign in.',
      'The menu on the left is grouped by department: Sales & CRM, Operations, Transport, Customs, Warehouse, Finance, HR, Masters, Tools and Administration. You see the groups your role allows.',
      'Click a group to open it and choose a list, for example Operations → All Shipments.',
      'Click a row to open the record. The buttons at the top right carry out its next steps; Print and More hold the documents and the less common steps.',
      'To find something quickly, type a job number, a container number, a customer or an invoice number in the search box at the top (or press / first).',
      'To leave, click your name at the top right and choose Sign out.'] },
    { title: 'Change your password', minutes: 2, at: '0:21', summary: 'Choose a new password for your own account.', steps: [
      'Click your name at the top right and choose Change password.',
      'Type your current password, then the new password twice (at least 8 characters, with letters and numbers).',
      'Press Change password. Your other devices are signed out and must sign in with the new password.'] },
    { title: 'Turn on two-step sign-in', minutes: 4, summary: 'Protect your account with a 6-digit code from an authenticator app on your phone.', steps: [
      'Install an authenticator app on your phone (Google Authenticator, Microsoft Authenticator, Authy or any other).',
      'In Navigator One click your name at the top right and choose Two-step sign-in, then press Set up.',
      'In the authenticator app choose “add account” and “enter a key”, and type the key shown on the screen.',
      'Type the 6-digit code the app now shows and press Turn on.',
      'From now on, after your password you are asked for the “Code from your authenticator app” each time you sign in.',
      'To switch it off again, open Two-step sign-in, type your password and press Turn off.'] },
    { title: 'Approve or reject a request', minutes: 3, screen: '/e/approval_request?view=mine', summary: 'Some steps, such as posting a large invoice, wait for an approver. This is where the approver answers.', steps: [
      'A notification (the bell at the top) tells you that an approval is needed.',
      'Open Tools → Approvals. The list “Waiting for me” shows the requests addressed to you.',
      'Open a request and read what is asked; Open the Record shows the document itself.',
      'Press Approve to let the step go ahead, or Reject to stop it. The person who asked is told at once.',
      'When the last level has approved, the step is carried out automatically in the name of the person who asked.'] },
  ], quiz: [
    ['Where do you change your own password?', 'Administration → Users', 'Your name at the top right → Change password', 'Masters → Organizations', 'B'],
    ['What do you need for two-step sign-in?', 'An authenticator app that shows 6-digit codes', 'A second e-mail address', 'A new browser', 'A'],
    ['Where do you find the requests that wait for your approval?', 'Finance → Journals', 'Tools → Approvals', 'Administration → Audit Log', 'B'],
    ['What does the search box at the top find?', 'Only customers', 'Only invoices', 'Jobs, containers, customers and documents', 'C'],
  ] },
  { name: 'Sales: From Enquiry to Quotation', department: 'Sales', summary: 'Recording what the customer asks for, quoting it and winning the job.', lessons: [
    { title: 'Record an enquiry', minutes: 4, screen: '/e/enquiry', at: '3:41', summary: 'An enquiry holds what the customer wants moved, from where to where.', steps: [
      'Open Sales & CRM → Enquiries and press New Enquiry.',
      'Choose the Customer, the Mode and the Direction.',
      'Choose the Origin and the Destination and describe the cargo.',
      'Press Save. The enquiry gets its number and appears in the list.'] },
    { title: 'Turn an enquiry into a quotation', minutes: 6, screen: '/e/quotation', at: '3:41', summary: 'The quotation takes over the details of the enquiry; you add the charges and send it.', steps: [
      'Open the enquiry and press Create Quotation. The new quotation opens with the message “Quotation … created — add charges and send”.',
      'Add a line for each charge: the charge, the quantity and the selling rate. Enter the cost as well, so that the margin is right.',
      'Press Save and check the totals.',
      'Choose Print to open the quotation for the customer.',
      'When it has gone to the customer, press Mark as Sent.'] },
    { title: 'Win the quotation and open the job', minutes: 3, screen: '/e/quotation', at: '3:41', summary: 'An accepted quotation becomes a job with one click.', steps: [
      'When the customer agrees, open the quotation and press Customer Accepted. (Customer Rejected records a lost quotation.)',
      'Press Convert to Shipment. The job opens with the route, the cargo and the charges of the quotation.',
      'The quotation now shows the status Converted and counts as won in the win rate.'] },
  ], quiz: [
    ['Which button on an enquiry starts the quotation?', 'Create Quotation', 'Convert to Shipment', 'Post', 'A'],
    ['What do you press when the quotation has gone to the customer?', 'Close Job', 'Mark as Sent', 'Record Payment', 'B'],
    ['How does an accepted quotation become a job?', 'It is typed again under Operations', 'With Convert to Shipment on the quotation', 'Finance opens it', 'B'],
  ] },
  { name: 'Operations: Running a Job', department: 'Operations', summary: 'Opening a job, moving it through its milestones and billing it.', lessons: [
    { title: 'Open a job', minutes: 5, screen: '/e/shipment', at: '5:56', summary: 'A job (shipment) is opened from an accepted quotation or directly.', steps: [
      'From a quotation: press Convert to Shipment on the accepted quotation.',
      'Directly: open Operations → All Shipments and press New Shipment.',
      'Choose the Mode, the Direction and the Customer, then the Port of Loading and the Port of Discharge.',
      'Fill in the dates you know (ETD and ETA) and the cargo details, then press Save. The job gets its number.'] },
    { title: 'Move the job through its milestones', minutes: 5, screen: '/e/shipment', at: '5:56', summary: 'Each button moves the job one step on and stamps the milestone.', steps: [
      'Open the job and press Confirm Booking once the carrier has confirmed the space.',
      'Press Mark Departed when the cargo has left, and Mark Arrived when it has reached the destination.',
      'Press Mark Delivered when the consignee has the cargo.',
      'When everything is invoiced, press Close Job. A closed job can no longer be changed.'] },
    { title: 'Bill the job', minutes: 4, screen: '/e/shipment', at: '10:18', summary: 'The charges of the job become the customer invoice and the vendor bills.', steps: [
      'Open the job and check its charges: the selling amounts and the costs with their vendors.',
      'Press Create Customer Invoice. A draft invoice is made from the selling charges that are not invoiced yet; the message names it.',
      'Press Create Vendor Bills to make draft bills from the cost lines, one for each vendor.',
      'Finance reviews the drafts and posts them.'] },
  ] },
  { name: 'Finance: Invoices and Payments', department: 'Finance', summary: 'Raising and posting an invoice and receiving the money.', lessons: [
    { title: 'Raise and post a customer invoice', minutes: 5, screen: '/e/invoice?view=ar', at: '10:18', summary: 'A draft invoice changes nothing in the books; posting does.', steps: [
      'Open Finance → Customer Invoices and press New Customer Invoice (or open the draft that Operations made from the job).',
      'Choose the customer under Customer / Vendor, check the Invoice Date and the Currency.',
      'Add the lines: Description, Qty and Rate, with the tax code where tax applies.',
      'Press Save and check the total.',
      'Press Post. The journal is written and the amount shows in the customer’s balance. A posted invoice can no longer be edited.'] },
    { title: 'Receive a payment', minutes: 4, screen: '/e/payment?view=receipts', at: '10:18', summary: 'Record the money received against the invoice it pays.', steps: [
      'Open the posted invoice and press Record Payment. A draft receipt opens with the message “… created — review and post it”.',
      'Check the amount, the Date and the Bank / Cash Account the money arrived in.',
      'Press Post. The invoice’s balance goes down; when it reaches zero the invoice shows as paid.',
      'All receipts are listed under Finance → Receipts.'] },
  ] },
  { name: 'Administration', department: 'Administration', summary: 'Setting up companies, countries, approvals and looking after the data.', lessons: [
    { title: 'Add a legal entity', minutes: 5, screen: '/e/legal_entity', at: '12:27', summary: 'Each company of the group keeps its own books in its own currency.', steps: [
      'Open Administration → Legal Entities and press New Legal Entity.',
      'Type a short Code (it heads the document numbers of this company), the Name and the Registered Name.',
      'Choose the Country and the Base Currency, and type the Tax Registration No.',
      'Press Save.',
      'Open Administration → Branches, open each office of this company and choose it under Legal Entity. Records made in that office are then kept in this company’s books.'] },
    { title: 'Install a country pack', minutes: 3, screen: '/e/country_pack', at: '12:27', summary: 'A country pack sets up the tax codes and tax rules of a country.', steps: [
      'Open Administration → Country Packs. Each pack shows what it sets up and whether it is Available or Installed.',
      'Open the pack of the country and press Install, then confirm.',
      'Codes that already exist are left as they are. The new tax codes are under Masters → Tax Codes and the rules under Masters → Tax Rules.'] },
    { title: 'Set up an approval rule', minutes: 6, screen: '/e/approval_rule', at: '13:35', summary: 'Decide which steps need someone’s approval, and whose.', steps: [
      'Open Administration → Approval Rules and press New Approval Rule.',
      'Give the rule a Name. Under Object type the key of the object (for example invoice) and under Action the key of the step that needs approval (for example post).',
      'To ask only in some cases, fill in Only When Field, Is and Value; leave them blank to ask every time.',
      'Under Approval Levels add a line for each level with its approver.',
      'Press Save. From now on the step waits under Tools → Approvals until it is approved.'] },
    { title: 'Back up and check your data', minutes: 4, screen: '/board/plat_system', summary: 'A backup is taken every night; here you see it and take one yourself.', steps: [
      'Open Administration → System & Data. The tiles show the environment, the size of the database, and when the last backup was taken and whether it passed its check.',
      'To take a backup now, open Administration → Hosting & Data Protection and press Back Up Now.',
      'Open the backup from the list on the board to see its size, its checksum and the result of the check.',
      'Record the date of your last restore test on Hosting & Data Protection; the board reminds you when the next one is due.'] },
  ] },
  { name: 'Customer Support', department: 'Customer Support', summary: 'Answering customers’ tickets within the agreed time.', lessons: [
    { title: 'Answer a customer ticket', minutes: 5, screen: '/e/ticket?view=open', summary: 'Every question from a customer is a ticket with a target time for the first answer and for the solution.', steps: [
      'Open Support → Tickets. New tickets come from the customer portal, by e-mail or are raised by a colleague for a customer.',
      'Open a ticket and press Assign to Me if it has no owner yet.',
      'Type your answer under Reply, or pick a Canned Reply and adjust it.',
      'Under Reply As choose Reply to Customer, Reply and Wait for Customer (the clock stops until they answer), Reply and Resolve, or Internal Note (never shown to the customer).',
      'Press Save. The customer receives a public reply by e-mail and sees it in the portal.',
      'Support → Support Board shows the open tickets, the targets met and the customers’ ratings.'] },
  ] },
];
const RELEASES: { version: string; date: string; title: string; highlights: string; items: [area: string, kind: string, description: string, lesson?: string][] }[] = [
  { version: '1.0', date: '2026-11-02', title: 'First release', highlights: 'Sales, operations, customs, warehouse, finance and HR in one application, with a customer portal.', items: [
    ['Sales', 'New', 'Prospects, enquiries, freight rates and quotations, from the first call to the accepted offer.', 'Turn an enquiry into a quotation'],
    ['Operations', 'New', 'Sea, air and land jobs with milestones, documents and job profit.', 'Open a job'],
    ['Finance', 'New', 'Customer invoices, vendor bills, receipts and payments, posted to the ledger of each legal entity.', 'Raise and post a customer invoice'],
    ['Administration', 'New', 'Legal entities, country packs, approval rules and two-step sign-in.', 'Add a legal entity'],
  ] },
  { version: '1.1', date: '2026-12-07', title: 'Support desk, control tower and academy', highlights: 'A ticket desk for customers, one board for management, how-to lessons for every department, and nightly backups you can check.', items: [
    ['Customer Support', 'New', 'Ticket desk: customers raise tickets in the portal or by e-mail; each ticket has target times that stop while it waits for the customer.', 'Answer a customer ticket'],
    ['Management', 'New', 'Control Tower: jobs, volumes, revenue, gross profit, win rate, on-time arrival and cash on one board, against the period before, last year and your targets.'],
    ['Training', 'New', 'Academy: short lessons that follow the real screens, a quiz and a certificate for each course.', 'Sign in and find your way around'],
    ['Administration', 'New', 'System & Data: a backup every night with a check of every table, a restore routine for an empty database, and the register of personal data.', 'Back up and check your data'],
    ['Administration', 'Improved', 'Sandbox and training environments are marked as such, and nothing is sent from them to customers or other systems.'],
  ] },
];
/** Put in the lessons and release notes that come with the application (once per installation). */
export async function seedAcademy(db: Db): Promise<void> {
  if (!(await db.one(`INSERT INTO sequences (key, value) VALUES ('setup:platform2:academy', 1) ON CONFLICT (key) DO NOTHING RETURNING key`))) return;
  const lessonId = new Map<string, number>();
  for (const c of COURSES) {
    const course = await db.one(`INSERT INTO plat_course (name, department, language, summary, pass_mark, active) VALUES ($1, $2, 'English', $3, 75, true) RETURNING id`, [c.name, c.department, c.summary]);
    for (const [i, l] of c.lessons.entries()) {
      const row = await db.one(`INSERT INTO plat_lesson (course_id, seq, title, summary, steps, video_file, video_at, screen_path, minutes, language, active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'English', true) RETURNING id`,
        [course.id, i + 1, l.title, l.summary, l.steps.map((s, k) => `${k + 1}. ${s}`).join('\n'), l.at ? VIDEO : null, l.at ?? null, l.screen ?? null, l.minutes]);
      lessonId.set(l.title, row.id);
    }
    for (const [i, [question, a, b, cc, right]] of (c.quiz ?? []).entries()) {
      await db.query(`INSERT INTO plat_quiz_question (course_id, seq, question, option_a, option_b, option_c, correct, answer_set) VALUES ($1, $2, $3, $4, $5, $6, $7, true)`, [course.id, i + 1, question, a, b, cc, right]);
    }
  }
  for (const r of RELEASES) {
    const rel = await db.one(`INSERT INTO plat_release (version_name, release_date, title, highlights, status, published_at) VALUES ($1, $2, $3, $4, 'Published', now()) RETURNING id`, [r.version, r.date, r.title, r.highlights]);
    for (const [area, kind, description, lesson] of r.items) await db.query(`INSERT INTO plat_release_item (release_id, area, kind, description, lesson_id) VALUES ($1, $2, $3, $4, $5)`, [rel.id, area, kind, description, lesson ? lessonId.get(lesson) ?? null : null]);
  }
}
