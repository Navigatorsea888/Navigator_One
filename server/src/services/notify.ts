// In-app notifications: a short message for one user, linked to the record it is about.
import type { Ctx } from '../core/meta.ts';

export interface Notice { title: string; body?: string; entity?: string; recordId?: number }

export async function notify(ctx: Ctx, userIds: any[], notice: Notice): Promise<void> {
  const ids = [...new Set(userIds.map(Number).filter((x) => Number.isInteger(x) && x > 0))];
  for (const id of ids) {
    await ctx.db.query(`INSERT INTO notifications (user_id, title, body, entity, record_id) VALUES ($1, $2, $3, $4, $5)`,
      [id, notice.title.slice(0, 200), notice.body ?? null, notice.entity ?? null, notice.recordId ?? null]);
  }
}

/** The signed-in user's own notifications, newest first. */
export async function inbox(ctx: Ctx): Promise<{ unread: number; items: any[] }> {
  const items = (await ctx.db.query(`SELECT id, title, body, entity, record_id, read_at, created_at FROM notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 30`, [ctx.user.id])).rows;
  const c = await ctx.db.one(`SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`, [ctx.user.id]);
  return { unread: c?.n ?? 0, items };
}

/** Mark one notification (or all of them) as read. Only ever touches the caller's own. */
export async function markRead(ctx: Ctx, id?: number): Promise<void> {
  if (id) await ctx.db.query(`UPDATE notifications SET read_at = now() WHERE id = $1 AND user_id = $2 AND read_at IS NULL`, [id, ctx.user.id]);
  else await ctx.db.query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, [ctx.user.id]);
}
