import "./env.js";

import express, { type Request, Response, NextFunction } from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import { registerRoutes, botBearerAuth } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import { runMigrations, runNcMigrations, runImpuestosMigrations } from "./migrate";
import { verificarBucketImpuestos } from "./impuestos-storage";
import { seedDatabase } from "./seed";
import { pool, connectionString } from "./db";
import { syncMpReport } from "./mp-report-sync";
import { iniciarAutomatizacion } from "./automation";

const app = express();
const httpServer = createServer(app);

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    env: {
      SUPABASE_URL: !!process.env.SUPABASE_URL,
      DATABASE_URL: !!process.env.DATABASE_URL,
      NODE_ENV: process.env.NODE_ENV,
      connectionString: !!connectionString,
      connectionString_preview: connectionString ? connectionString.substring(0, 30) : 'NINGUNA',
    },
  });
});

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

const jsonParser = express.json({
  verify: (req, _res, buf) => {
    req.rawBody = buf;
  },
});
// /api/orders/interpret recibe fotos en base64 (hasta ~12 MB): ese endpoint trae su propio
// express.json con límite mayor (routes.ts). El resto sigue con el límite default (100 kb).
// 25/11: /api/purchases/interpret (foto de la boleta) también trae su propio express.json de 12 MB.
app.use((req, res, next) => (req.path === "/api/orders/interpret" || req.path === "/api/purchases/interpret" ? next() : jsonParser(req, res, next)));

app.use(express.urlencoded({ extended: false }));

app.set("trust proxy", 1);

const PgStore = connectPgSimple(session);

// A-01: el bot entra con Authorization: Bearer <BOT_API_TOKEN> (sin cookie). Va ANTES de express-session:
// si el token es válido arma req.session en memoria y express-session no crea ni lee sesiones.
app.use(botBearerAuth);

app.use(session({
  store: new PgStore({ pool, createTableIfMissing: true }),
  secret: process.env.SESSION_SECRET || "fallback-dev-secret",
  resave: false,
  saveUninitialized: false,
  // 16/11: la sesión se renueva con cada request. Antes vencía a los 7 días exactos del login, en medio del
  // trabajo (Joaquín y N. Silva el 16/11 a la misma hora que se habían logueado el 9/11): todo daba 401.
  rolling: true,
  cookie: {
    secure: process.env.NODE_ENV === "production",
    httpOnly: true,
    sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  },
}));

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }
      log(logLine);
    }
  });

  next();
});

(async () => {
  // Cada instrucción de migración ya corre en su propio try ("migration failed: …"); estos try son la red final.
  try {
    await runMigrations();
  } catch (err) {
    console.error("Startup error (runMigrations):", err);
  }
  try {
    await seedDatabase();
  } catch (err) {
    console.error("Startup error (seed):", err);
  }
  try {
    await runNcMigrations();
  } catch (err) {
    console.error("Startup error (runNcMigrations):", err);
  }
  try {
    await runImpuestosMigrations();
  } catch (err) {
    console.error("Startup error (runImpuestosMigrations):", err);
  }
  // No bloquea el arranque: el resultado queda logueado ("Storage impuestos: ...") y en memoria
  verificarBucketImpuestos().catch((err) => console.error("Startup error (Storage impuestos):", err));

  await registerRoutes(httpServer, app);

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";
    console.error("Internal Server Error:", err);
    if (res.headersSent) return next(err);
    return res.status(status).json({ message });
  });

  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen({ port, host: "0.0.0.0" }, () => {
    log(`serving on port ${port}`);
  });

  // A-13: programador (corte 14:00, plantillas de Meta)
  try { iniciarAutomatizacion(process.env.PUBLIC_URL ?? "https://sistema.vegetalesargentinos.com"); } catch (e: any) { log(`[A-13] no se pudo iniciar: ${e.message}`); }

  // Daily 3am Argentina (UTC-3 = 6am UTC) MP report sync — report is generated at 1am ART
  let _lastSyncDate = "";
  setInterval(async () => {
    const token = process.env.MP_ACCESS_TOKEN;
    if (!token) return;
    const now = new Date();
    const argHour = (now.getUTCHours() - 3 + 24) % 24;
    const argMin  = now.getUTCMinutes();
    const today   = now.toISOString().slice(0, 10);
    if (argHour === 3 && argMin <= 4 && _lastSyncDate !== today) {
      _lastSyncDate = today;
      try {
        const r = await syncMpReport(token);
        log(`[cron] MP report sync: ${r.synced} synced, ${r.skipped} skipped`);
      } catch (e: any) {
        log(`[cron] MP report sync error: ${e.message}`);
      }
    }
  }, 5 * 60 * 1000);
})();
