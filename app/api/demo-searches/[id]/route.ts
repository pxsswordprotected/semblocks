import { NextResponse } from "next/server";
import { filterDemoSearchByChannels, getDemoSearch } from "@/lib/demo-searches";
import { parseChannelFilter } from "@/lib/search-core";

type RouteContext = {
  params: Promise<{ id: string }>;
};

export const runtime = "nodejs";

// Public, zero-cost: serves a stored demo result snapshot. No OpenAI call.
// Optional `?channels=1,2` narrows search snapshots to those channels.
export async function GET(req: Request, context: RouteContext) {
  const { id } = await context.params;
  const demo = getDemoSearch(id);
  if (!demo) {
    return NextResponse.json({ error: "Demo not found" }, { status: 404 });
  }
  const channels = parseChannelFilter(
    new URL(req.url).searchParams.get("channels"),
  );
  return NextResponse.json({
    demo: channels ? filterDemoSearchByChannels(demo, channels) : demo,
  });
}
