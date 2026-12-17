import { notFound, redirect } from "next/navigation";
import { resolveInvite } from "@/lib/service";
export default async function RoomPage({
  params,
}: {
  params: Promise<{ code: string }>;
}) {
  const { code: param } = await params;
  const upper = param.toUpperCase();
  let code = upper;
  if (!/^[A-Z2-9]{6}$/.test(upper)) {
    const resolved = await resolveInvite(param);
    if (!resolved) notFound();
    code = resolved;
  }
  redirect(`/#${code}`);
}
