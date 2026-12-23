import { actOnRoom, clientIp, viewRoom } from "@/lib/api-handlers";
import { body, identity, respond } from "@/lib/http";
export const runtime = "nodejs";
type Context = { params: Promise<{ code: string }> };
export async function GET(request: Request, context: Context) {
  return respond(async (scope) => {
    const { code } = await context.params,
      id = await identity(scope);
    return viewRoom(code, id, new URL(request.url).searchParams);
  });
}
export async function POST(request: Request, context: Context) {
  return respond(async (scope) => {
    const input = await body(request);
    const { code } = await context.params,
      id = await identity(scope);
    return actOnRoom(code, id, clientIp(request.headers), input);
  });
}
