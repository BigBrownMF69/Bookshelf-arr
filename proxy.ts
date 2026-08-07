import { NextRequest, NextResponse } from "next/server";

export function proxy(request: NextRequest) {
  if (!sameOriginMutation(request)) {
    return secure(new NextResponse("Cross-origin request blocked", { status: 403 }));
  }
  const password = process.env.APP_PASSWORD;
  if (!password || request.nextUrl.pathname === "/api/health") return secure(NextResponse.next());
  const expectedUser = process.env.APP_USERNAME || "admin";
  const header = request.headers.get("authorization");
  if (header?.startsWith("Basic ")) {
    try {
      const decoded = atob(header.slice(6));
      const separator = decoded.indexOf(":");
      const username = separator >= 0 ? decoded.slice(0, separator) : decoded;
      const suppliedPassword = separator >= 0 ? decoded.slice(separator + 1) : "";
      if (username === expectedUser && suppliedPassword === password) return secure(NextResponse.next());
    } catch { /* malformed authorization header */ }
  }
  return secure(new NextResponse("Bookshelf-arr sign-in required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Bookshelf-arr", charset="UTF-8"' },
  }));
}

function sameOriginMutation(request: NextRequest) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return true;
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try { return new URL(origin).host === request.headers.get("host"); }
  catch { return false; }
}

function secure(response: NextResponse) {
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Referrer-Policy", "no-referrer");
  response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()");
  response.headers.set("Content-Security-Policy", "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'");
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|og.png).*)"],
};
