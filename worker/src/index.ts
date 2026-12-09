// Placeholder Worker: proves deployment and reserves the site URL.
// Serves no user data and needs no secrets.

const page = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Work briefing</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1rem">
<h1>Work briefing</h1>
<p>The hosted proof of concept is being built. Nothing is available here yet.</p>
</body>
</html>`;

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return Response.json(
        { ok: true, service: "work-briefing", stage: "placeholder" },
        { headers: { "Cache-Control": "no-store" } },
      );
    }
    return new Response(page, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  },
};
