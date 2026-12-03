import { setTimeout } from "node:timers/promises";
import type { InStatement } from "@libsql/client";
import type { getDb } from "@/db";
import { automaticExtraFollowUpAction } from "@/app/lib/follow-up-links";
import { sessionLabel } from "@/app/lib/reflection-activity";
import { ApiError } from "@/app/lib/reflection-errors";
import type { StaffUser } from "@/app/lib/reflection-membership";

type CancellationDatabase = Pick<ReturnType<typeof getDb>, "$client">;

export async function cancelReflection(
  db: CancellationDatabase,
  user: StaffUser,
  id: string,
  now = new Date(),
): Promise<string[]> {
  for (const delay of [0, 25, 100]) {
    if (delay) await setTimeout(delay);
    try {
      return await cancelLinkedSessions(db, user, id, now);
    } catch (error) {
      if (typeof error !== "object" || error === null || !("code" in error)
        || !/^SQLITE_(BUSY|LOCKED)(_|$)/.test(String(error.code))) throw error;
    }
  }
  throw new ApiError(409, "Another change is in progress. Try removing the reflection again.");
}

async function cancelLinkedSessions(db: CancellationDatabase, user: StaffUser, id: string, now: Date) {
  const transaction = await db.$client.transaction("write");
  try {
    const { rows: [source] } = await transaction.execute({
      sql: `SELECT source.student_id, source.cancelled_at, pupil.name AS student_name
            FROM reflection_assignments source INNER JOIN students pupil ON pupil.id = source.student_id
            WHERE source.id = ?`,
      args: [id],
    });
    if (!source) throw new ApiError(404, "This reflection session could not be found. Refresh the register.");
    if (source.cancelled_at !== null) return [];

    const timestamp = now.toISOString();
    // Include recorded and cancelled intermediates in the traversal. Only the
    // selected session and pending descendants are removed from the register.
    // UNION deduplicates each ID, so even a malformed historical cycle ends.
    const { rows } = await transaction.execute({
      sql: `WITH RECURSIVE extra_links AS (
              SELECT target_id, MAX(CASE WHEN json_valid(details) THEN json_extract(details, '$.sourceId') END) AS source_id
              FROM activity_events WHERE action = ? AND target_type = 'reflection'
              GROUP BY target_id
            ), linked(id) AS (
              SELECT id FROM reflection_assignments WHERE id = ?
              UNION
              SELECT child.id FROM reflection_assignments child
              LEFT JOIN extra_links extra ON extra.target_id = child.id
              INNER JOIN linked parent ON COALESCE(child.rescheduled_from_id, extra.source_id) = parent.id
              WHERE child.student_id = ?
            )
            UPDATE reflection_assignments
            SET cancelled_at = ?, cancelled_by_user_id = ?, updated_at = ?, updated_by_user_id = ?
            WHERE id IN (SELECT id FROM linked) AND cancelled_at IS NULL AND (id = ? OR status = 'pending')
            RETURNING id, date, slot`,
      args: [automaticExtraFollowUpAction, id, source.student_id, timestamp, user.userId, timestamp, user.userId, id],
    });
    const removed = rows.sort((a, b) => Number(b.id === id) - Number(a.id === id)
      || String(a.date).localeCompare(String(b.date)) || String(a.id).localeCompare(String(b.id)));
    const events: InStatement[] = removed.map(row => ({
      sql: `INSERT INTO activity_events (id, actor_id, actor_name, action, target_type, target_id, target_name, details, created_at)
            VALUES (?, ?, ?, 'reflection.cancelled', 'reflection', ?, ?, ?, ?)`,
      args: [crypto.randomUUID(), user.memberId, user.displayName, row.id, source.student_name,
        `${row.id === id ? "" : "Linked pending follow-up removed · "}${row.date} · ${sessionLabel(row.slot === "morning" ? "morning" : "lunch")}`,
        timestamp],
    }));
    await transaction.batch(events);
    await transaction.commit();
    return removed.map(row => String(row.id));
  } finally {
    try {
      if (!transaction.closed) await transaction.rollback();
    } catch {
      // Preserve the original error if the connection cannot roll back.
    } finally {
      transaction.close();
    }
  }
}
