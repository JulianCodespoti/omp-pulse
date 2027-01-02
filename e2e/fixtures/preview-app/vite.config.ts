import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Connect } from "vite";

// The dev server of an ordinary app: React, Tailwind, a small API of its own, and what a proxy gets wrong most
// easily. A redirect with the address it believes it has, a cookie, a stream of events and a body sent back.
const orders = [
  { id: 42, name: "Ethiopia Guji", bags: 12, state: "Roasting" },
  { id: 43, name: "Colombia Huila", bags: 4, state: "Shipped" },
  { id: 44, name: "Kenya Nyeri AA", bags: 30, state: "Waiting" },
];

const api: Connect.NextHandleFunction = (req, res, next) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const json = (body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(200, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/api/orders") return json(orders);
  if (url.pathname === "/api/sign-in") {
    res.setHeader("set-cookie", ["sid=abc123; Path=/; HttpOnly; SameSite=Lax", "theme=warm; Path=/; Domain=localhost"]);
    return json({ ok: true });
  }
  if (url.pathname === "/api/who") {
    return json({ cookie: req.headers.cookie ?? "", host: req.headers.host, origin: req.headers.origin ?? null, forwarded: req.headers["x-forwarded-for"] ?? null });
  }
  if (url.pathname === "/api/old") {
    res.writeHead(302, { location: `http://${req.headers.host}/pricing?from=old` });
    return res.end();
  }
  if (url.pathname === "/api/echo") {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      json({ method: req.method, bytes: body.length, type: req.headers["content-type"] ?? null, auth: req.headers.authorization ?? null });
    });
    return;
  }
  if (url.pathname === "/api/ticks") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    let n = 0;
    const timer = setInterval(() => {
      res.write(`data: ${++n}\n\n`);
      if (n === 3) { clearInterval(timer); res.end(); }
    }, 60);
    req.on("close", () => clearInterval(timer));
    return;
  }
  next();
};

export default defineConfig({
  plugins: [react(), tailwindcss(), { name: "shop-api", configureServer: (server) => void server.middlewares.use(api) }],
  clearScreen: false,
});
