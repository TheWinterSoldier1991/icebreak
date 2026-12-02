import { type NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/proxy";

export function proxy(request: NextRequest) {
  return updateSession(request);
}

export const config = {
  matcher: [
    { source: "/", has: [{ type: "query", key: "code" }] },
    { source: "/", has: [{ type: "host", value: "icebreak-(?!ten\\.vercel\\.app$).+\\.vercel\\.app" }] },
  ],
};
