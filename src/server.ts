import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import { createServer } from "node:http";
import { config } from "./config";
import { prisma } from "./db";
import { authRouter } from "./routes/auth";
import { chatRouter } from "./routes/chat";
import { errorHandler } from "./lib/http";
import { attachRealtime } from "./realtime";
import { ensureOwner } from "./seed";

const app = express();
app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: "same-site" } }));
app.use(cors({ origin: config.FRONTEND_URL, credentials: true }));
app.use(express.json({ limit: "1mb" }));
app.use(cookieParser());

app.get("/api/health", async (_req, res) => {
  let db = "ok";
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    db = "error";
  }
  res.status(db === "ok" ? 200 : 503).json({ ok: db === "ok", db, time: new Date().toISOString() });
});

app.use("/api/auth", authRouter);
app.use("/api/chat", chatRouter);

app.use("/api", (_req, res) => {
  res.status(404).json({ error: { code: "NOT_FOUND", message: "Endpoint tidak ditemukan" } });
});

app.get("/", (_req, res) => {
  res.json({ name: "MIYU API", status: "running" });
});

app.use(errorHandler);

const server = createServer(app);
attachRealtime(server);

async function main() {
  await prisma.$connect();
  await ensureOwner();
  server.listen(config.listenPort, "0.0.0.0", () => {
    console.log(`MIYU API berjalan di 0.0.0.0:${config.listenPort} (${config.NODE_ENV})`);
  });
}

main().catch((err) => {
  console.error("Gagal menjalankan server:", err);
  process.exit(1);
});

const shutdown = async () => {
  await prisma.$disconnect();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
