import { body, identity, respond } from "@/lib/http";
import { validateGuessInput } from "@/lib/guess-input";
import { dailyAction } from "@/lib/daily";
import { rateLimit } from "@/lib/store";
export const runtime = "nodejs";
export async function GET() {
  return respond(async (scope) => dailyAction(await identity(scope)));
}
export async function POST(request: Request) {
  return respond(async (scope) => {
    const input = await body(request);
    validateGuessInput(input);
    const id = await identity(scope);
    await rateLimit(id, "daily", 120);
    return dailyAction(id, input);
  });
}
