import { body, identity, respond } from "@/lib/http";
import { playSolo } from "@/lib/api-handlers";
import { soloAction } from "@/lib/solo";
export const runtime = "nodejs";
export async function GET() {
  return respond(async (scope) => soloAction(await identity(scope)));
}
export async function POST(request: Request) {
  return respond(async (scope) => {
    const input = await body(request);
    return playSolo(await identity(scope), input);
  });
}
