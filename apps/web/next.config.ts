import type { NextConfig } from "next";

// The browser only ever talks to this site. Vercel forwards /api/v1/* to the
// Render API, so the refresh-token cookie is set by and sent to the same site
// the user is on. When the browser called Render directly, the cookie was a
// third-party cookie (vercel.app and onrender.com are different sites), and
// Safari blocks those, so Safari users were signed out on every reload.
//
// API_PROXY_TARGET is read at build time, on the server only. Bare origin:
// no trailing slash, no /api/v1 (the path is kept as-is by the rewrite).
export function apiProxyTarget(env: Record<string, string | undefined> = process.env): string {
  const raw = env.API_PROXY_TARGET?.trim();
  if (!raw) {
    if (env.VERCEL) {
      throw new Error(
        "API_PROXY_TARGET is not set. Add it in Vercel (Settings > Environment Variables), e.g. https://medtrack-api-wuad.onrender.com"
      );
    }
    return "http://localhost:4000";
  }
  const target = raw.replace(/\/+$/, "");
  if (!/^https?:\/\/[^/]+$/.test(target)) {
    throw new Error(
      `API_PROXY_TARGET must be a bare origin like https://example.onrender.com (no path), got: ${raw}`
    );
  }
  return target;
}

const nextConfig: NextConfig = {
  async rewrites() {
    return [
      {
        source: "/api/v1/:path*",
        destination: `${apiProxyTarget()}/api/v1/:path*`,
      },
    ];
  },
};

export default nextConfig;
