import { NextResponse } from "next/server";
import { requireAdminApi } from "@/lib/admin-api";
import { getPipelineStatus } from "@/lib/pipeline-status";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Owner-only: exposes run errors and memory use of the unattended pipeline.
export async function GET() {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;

  try {
    return NextResponse.json(getPipelineStatus());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
