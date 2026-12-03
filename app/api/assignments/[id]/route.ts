import { getDb } from "@/db";
import { authenticatedApi, json, readJson } from "@/app/lib/reflection-api";
import { attendanceInput, validId } from "@/app/lib/reflection-validation";
import { recordReflectionAttendance } from "@/app/lib/automatic-follow-up";
import { cancelReflection } from "@/app/lib/cancel-reflection";

type RouteContext = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, context: RouteContext) {
  return authenticatedApi(request, true, async (user) => {
    const id = validId((await context.params).id);
    const status = attendanceInput(await readJson(request));
    return json({ ok: true, ...await recordReflectionAttendance(getDb(), user, id, status) });
  });
}

export async function DELETE(request: Request, context: RouteContext) {
  return authenticatedApi(request, true, async (user) => {
    const id = validId((await context.params).id);
    const cancelledIds = await cancelReflection(getDb(), user, id);
    return json({ ok: true, cancelledIds, cancelled: cancelledIds.length });
  });
}
