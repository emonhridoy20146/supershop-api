import { BRAND_COLOR, BRAND_NAME } from "@supershop/shared";
import type { Request, Response } from "express";

/*
 * GET / (D-279): what someone sees when they open the API's own address in a browser, such as
 * the owner checking a fresh server. Public, like /api/v1/health, and says no more than it does:
 * the shop's name, that the API answers, and where the health checks are. No version, settings,
 * database detail or route list. Every other path that matches nothing is still NOT_FOUND.
 */

const HEALTH = "/api/v1/health";
const READY = "/api/v1/health/ready";

const checkedAt = (now: Date) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Dhaka",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(now);

const { light, dark } = BRAND_COLOR;

/** The page is built from constants and the clock only; nothing from the request goes into it. */
export function landingHtml(now: Date): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${BRAND_NAME} · API</title>
<style>
:root{--bg:${light.background};--fg:${light.foreground};--primary:${light.primary};--accent:${light.accent};color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:${dark.background};--fg:${dark.foreground};--primary:${dark.primary};--accent:${dark.accent}}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{width:100%;max-width:32rem;border:1px solid color-mix(in srgb,var(--fg) 14%,transparent);border-top:4px solid var(--primary);border-radius:12px;padding:28px 24px}
h1{margin:0 0 12px;font-size:1.5rem;line-height:1.25;color:var(--primary)}
.status{display:inline-flex;align-items:center;gap:8px;margin:0 0 16px;padding:4px 12px;border-radius:999px;font-weight:600;background:color-mix(in srgb,var(--primary) 14%,transparent)}
.status::before{content:"";width:10px;height:10px;border-radius:50%;background:var(--primary)}
p{margin:0 0 12px}
.muted{opacity:.72;font-size:.875rem}
ul{margin:16px 0 0;padding:0;list-style:none;display:flex;flex-wrap:wrap;gap:8px}
a{display:inline-block;padding:8px 14px;border-radius:8px;border:1px solid color-mix(in srgb,var(--fg) 20%,transparent);color:var(--fg);text-decoration:none;font-weight:500}
a:hover,a:focus-visible{border-color:var(--primary);outline:none}
</style>
</head>
<body>
<main>
<h1>${BRAND_NAME}</h1>
<p class="status">The API is running</p>
<p>This is the server behind the back office, the tills and the apps. There is nothing to do on this page; open the back office to use the shop.</p>
<p class="muted">Checked ${checkedAt(now)} (Bangladesh time).</p>
<ul>
<li><a href="${HEALTH}">Health check</a></li>
<li><a href="${READY}">Database check</a></li>
</ul>
</main>
</body>
</html>
`;
}

/** A browser gets the page; anything else (curl, an uptime monitor) gets the usual JSON envelope. */
export function landing(req: Request, res: Response): void {
  const now = new Date();
  res.set("Cache-Control", "no-store");
  if (req.accepts(["json", "html"]) === "html") {
    res.type("html").send(landingHtml(now));
    return;
  }
  res.json({
    data: {
      name: BRAND_NAME,
      status: "ok",
      message: "The API is running",
      health: HEALTH,
      time: now.toISOString(),
    },
  });
}
