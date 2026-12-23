import { body, identity, respond } from "@/lib/http";
import { openRoom } from "@/lib/api-handlers";
export const runtime = "nodejs";
// A no-op the home page calls so this function is warm before "Create room".
// It touches no storage, so it costs no Redis commands.
export async function GET() {
  return new Response(null, {
    status: 204,
    headers: { "Cache-Control": "no-store" },
  });
}
export async function POST(request: Request) {
  return respond(async (scope) => {
    const input = await body(request),
      id = await identity(scope);
    return openRoom(id, input);
  });
}
