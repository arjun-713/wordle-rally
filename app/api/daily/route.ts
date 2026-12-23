import { body, identity, respond } from "@/lib/http";
import { playDaily } from "@/lib/api-handlers";
import { dailyAction } from "@/lib/daily";
export const runtime = "nodejs";
export async function GET() {
  return respond(async (scope) => dailyAction(await identity(scope)));
}
export async function POST(request: Request) {
  return respond(async (scope) => {
    const input = await body(request);
    return playDaily(await identity(scope), input);
  });
}
