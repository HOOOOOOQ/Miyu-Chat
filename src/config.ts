import { z } from "zod";

const schema = z.object({
  DATABASE_URL: z.string().min(10),
  JWT_SECRET: z.string().min(32, "JWT_SECRET minimal 32 karakter"),
  JWT_REFRESH_SECRET: z.string().min(32, "JWT_REFRESH_SECRET minimal 32 karakter"),
  OWNER_USERNAME: z.string().min(3).default("pall"),
  OWNER_EMAIL: z.string().email().default("pall@miyu.local"),
  OWNER_INITIAL_PASSWORD: z.string().min(1, "OWNER_INITIAL_PASSWORD wajib diisi"),
  PORT: z.coerce.number().int().positive().default(3000),
  SERVER_PORT: z.coerce.number().int().positive().optional(),
  FRONTEND_URL: z.string().default("http://localhost:3000"),
  NODE_ENV: z.string().default("development"),
  UPLOAD_DIR: z.string().default("./uploads"),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  SMTP_FROM: z.string().optional(),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  throw new Error(`Konfigurasi .env tidak valid -> ${issues}`);
}

const raw = parsed.data;

export const config = {
  ...raw,
  // Panel mengisi PORT dan SERVER_PORT dengan 3000. Pakai yang tersedia.
  listenPort: raw.SERVER_PORT ?? raw.PORT,
  isProduction: raw.NODE_ENV === "production",
  accessTokenTtl: "15m",
  refreshTokenTtlDays: 30,
  emailTokenTtlMinutes: 60,
  smtpEnabled: Boolean(raw.SMTP_HOST && raw.SMTP_PORT),
};
