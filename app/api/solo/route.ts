import { body, identity, respond } from "@/lib/http";
import { validateGuessInput } from "@/lib/guess-input";
import { soloAction } from "@/lib/solo";
import { rateLimit } from "@/lib/store";
export const runtime = "nodejs";
export async function GET() {
  return respond(async (scope) => soloAction(await identity(scope)));
}
export async function POST(request: Request) {
  return respond(async (scope) => {
    const input = await body(request);
    validateGuessInput(input);
    const id = await identity(scope);
    await rateLimit(id, "solo", 120);
    return soloAction(id, input);
  });
}
