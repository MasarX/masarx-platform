import { NextRequest, NextResponse } from "next/server";
import { createSecurityMiddleware } from "../shared/security-middleware";
import { PATH_HEADER } from "./app/_frame/titles";

// Next.js proxy config must stay statically analyzable (inline literal).
export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|css|js|map)$).*)",
  ],
};

const secure = createSecurityMiddleware(process.env.NEXT_PUBLIC_SUPABASE_URL);

export function proxy(request: NextRequest) {
  const pathname = request.nextUrl.pathname;
  if (pathname === "/delivery-signing" || pathname === "/delivery-signing/") {
    // The handler sets its own nonce, strict CSP, Referrer-Policy, and Cache-Control.
    return NextResponse.next();
  }
  const headers = new Headers(request.headers);
  headers.set(PATH_HEADER, pathname);
  return secure(new NextRequest(request.url, { headers }));
}
