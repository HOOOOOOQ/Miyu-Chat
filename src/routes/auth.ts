import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { prisma } from "../db";
import { config } from "../config";
import { badRequest, conflict, forbidden, notFound, parse, unauthorized, wrap } from "../lib/http";
import {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  assertStrongPassword,
  clearAuthCookies,
  DUMMY_HASH,
  hashPassword,
  randomToken,
  setAuthCookies,
  sha256,
  signAccessToken,
  signRefreshToken,
  verifyPassword,
  verifyRefreshToken,
} from "../lib/security";
import { createSession, logAuthEvent } from "../lib/session";
import { sendMail } from "../lib/mailer";
import { requireAuth, requireVerified } from "../middleware/auth";

export const authRouter = Router();

const limiter = (limit: number) =>
  rateLimit({ windowMs: 15 * 60 * 1000, limit, standardHeaders: true, legacyHeaders: false, message: { error: { code: "RATE_LIMITED", message: "Terlalu banyak percobaan. Coba lagi beberapa menit lagi." } } });

const usernameSchema = z
  .string()
  .trim()
  .min(3, "Username minimal 3 karakter")
  .max(32)
  .regex(/^[a-zA-Z0-9_.]+$/, "Username hanya boleh huruf, angka, titik, dan garis bawah");

const emailSchema = z.string().trim().toLowerCase().email("Format email tidak valid").max(191);

const registerSchema = z
  .object({
    displayName: z.string().trim().min(1, "Nama tampilan wajib diisi").max(64),
    username: usernameSchema,
    email: emailSchema,
    password: z.string().min(1, "Password wajib diisi").max(128),
    confirmPassword: z.string(),
  })
  .refine((d) => d.password === d.confirmPassword, { message: "Konfirmasi password tidak sama", path: ["confirmPassword"] });

const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) });
const tokenSchema = z.object({ token: z.string().min(20).max(200) });
const forgotSchema = z.object({ email: emailSchema });
const resetSchema = z
  .object({ token: z.string().min(20).max(200), password: z.string().max(128), confirmPassword: z.string() })
  .refine((d) => d.password === d.confirmPassword, { message: "Konfirmasi password tidak sama", path: ["confirmPassword"] });
const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().max(128), confirmPassword: z.string() })
  .refine((d) => d.newPassword === d.confirmPassword, { message: "Konfirmasi password tidak sama", path: ["confirmPassword"] });
const deleteAccountSchema = z.object({ password: z.string().min(1).max(128) });

// Data profil yang aman dikirim ke client. Tidak pernah berisi hash password.
const userSelect = {
  id: true,
  username: true,
  displayName: true,
  email: true,
  bio: true,
  avatarUrl: true,
  platformRole: true,
  status: true,
  isVerified: true,
  emailVerifiedAt: true,
  mustChangePassword: true,
  createdAt: true,
  lastSeenAt: true,
  photoVisibility: true,
  lastSeenVisibility: true,
  onlineVisibility: true,
  messageVisibility: true,
  groupAddVisibility: true,
} as const;

function publicUser<T extends { emailVerifiedAt: Date | null }>(u: T) {
  const { emailVerifiedAt, ...rest } = u;
  return { ...rest, emailVerified: Boolean(emailVerifiedAt) };
}

async function sendVerificationEmail(userId: string, email: string, displayName: string) {
  const token = randomToken(32);
  await prisma.emailToken.create({
    data: {
      userId,
      purpose: "VERIFY_EMAIL",
      tokenHash: sha256(token),
      expiresAt: new Date(Date.now() + config.emailTokenTtlMinutes * 60 * 1000),
    },
  });
  const link = `${config.FRONTEND_URL}/verify-email?token=${token}`;
  await sendMail(
    email,
    "Verifikasi email MIYU",
    `Halo ${displayName},\n\nKlik link berikut untuk memverifikasi email kamu (berlaku ${config.emailTokenTtlMinutes} menit):\n${link}\n\nJika kamu tidak merasa mendaftar, abaikan email ini.`,
  );
}

// POST /api/auth/register
authRouter.post(
  "/register",
  limiter(20),
  wrap(async (req, res) => {
    const data = parse(registerSchema, req.body);
    assertStrongPassword(data.password);

    const exists = await prisma.user.findFirst({
      where: { OR: [{ email: data.email }, { username: data.username }] },
      select: { email: true, username: true },
    });
    if (exists) {
      if (exists.email === data.email) throw conflict("Email sudah terdaftar", "EMAIL_TAKEN");
      throw conflict("Username sudah dipakai", "USERNAME_TAKEN");
    }

    const user = await prisma.user.create({
      data: {
        displayName: data.displayName,
        username: data.username,
        email: data.email,
        passwordHash: await hashPassword(data.password),
      },
      select: userSelect,
    });

    await sendVerificationEmail(user.id, user.email, user.displayName);
    await createSession(req, res, user.id);
    await logAuthEvent("LOGIN_SUCCESS", req, user.id);
    res.status(201).json({ user: publicUser(user), needsEmailVerification: true });
  }),
);

// POST /api/auth/login
authRouter.post(
  "/login",
  limiter(30),
  wrap(async (req, res) => {
    const data = parse(loginSchema, req.body);
    const user = await prisma.user.findUnique({
      where: { email: data.email },
      select: { ...userSelect, passwordHash: true, deletedAt: true },
    });

    // Selalu jalankan bcrypt supaya waktu respons tidak membocorkan apakah email terdaftar.
    const ok = await verifyPassword(data.password, user?.passwordHash ?? DUMMY_HASH);
    if (!user || user.deletedAt || !ok) {
      if (user) await logAuthEvent("LOGIN_FAILED", req, user.id);
      throw unauthorized("Email atau password salah", "INVALID_CREDENTIALS");
    }
    if (user.status !== "ACTIVE") {
      await logAuthEvent("LOGIN_FAILED", req, user.id);
      throw forbidden("Akun kamu sedang disuspend atau diblokir", "ACCOUNT_RESTRICTED");
    }

    await createSession(req, res, user.id);
    await prisma.user.update({ where: { id: user.id }, data: { lastSeenAt: new Date() } });
    await logAuthEvent("LOGIN_SUCCESS", req, user.id);
    const { passwordHash: _hash, deletedAt: _deleted, ...rest } = user;
    res.json({ user: publicUser(rest), mustChangePassword: user.mustChangePassword });
  }),
);

// POST /api/auth/refresh  (memutar refresh token; token lama yang dipakai ulang mencabut sesi)
authRouter.post(
  "/refresh",
  wrap(async (req, res) => {
    const token: string | undefined = req.cookies?.[REFRESH_COOKIE];
    if (!token) throw unauthorized("Refresh token tidak ada", "NO_REFRESH");

    let sessionId: string;
    try {
      sessionId = verifyRefreshToken(token).sessionId;
    } catch {
      clearAuthCookies(res);
      throw unauthorized("Refresh token tidak valid", "REFRESH_INVALID");
    }

    const session = await prisma.session.findUnique({ where: { id: sessionId } });
    if (!session || session.revokedAt || session.expiresAt < new Date()) {
      clearAuthCookies(res);
      throw unauthorized("Sesi sudah berakhir, silakan login lagi", "SESSION_REVOKED");
    }
    if (session.refreshTokenHash !== sha256(token)) {
      // Token lama dipakai lagi: kemungkinan dicuri. Cabut sesi ini.
      await prisma.session.update({ where: { id: sessionId }, data: { revokedAt: new Date() } });
      clearAuthCookies(res);
      throw unauthorized("Sesi dicabut karena token tidak valid", "REFRESH_REUSED");
    }

    const next = signRefreshToken(sessionId);
    await prisma.session.update({
      where: { id: sessionId },
      data: { refreshTokenHash: next.hash, lastUsedAt: new Date(), ip: (req.ip ?? "").slice(0, 64) || null },
    });
    setAuthCookies(res, signAccessToken(session.userId, sessionId), next.token);
    res.json({ ok: true });
  }),
);

// POST /api/auth/logout  (tetap bisa dipakai saat access token sudah habis)
authRouter.post(
  "/logout",
  wrap(async (req, res) => {
    const token: string | undefined = req.cookies?.[REFRESH_COOKIE];
    if (token) {
      try {
        const { sessionId } = verifyRefreshToken(token);
        const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { userId: true } });
        if (session) {
          await prisma.session.update({ where: { id: sessionId }, data: { revokedAt: new Date() } });
          await logAuthEvent("LOGOUT", req, session.userId);
        }
      } catch {
        // Token rusak atau sudah habis: cukup hapus cookie.
      }
    }
    clearAuthCookies(res);
    res.json({ ok: true });
  }),
);

// GET /api/auth/me
authRouter.get(
  "/me",
  requireAuth,
  wrap(async (req, res) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id }, select: userSelect });
    res.json({ user: publicUser(user), sessionId: req.sessionId });
  }),
);

// POST /api/auth/verify-email
authRouter.post(
  "/verify-email",
  wrap(async (req, res) => {
    const { token } = parse(tokenSchema, req.body);
    const row = await prisma.emailToken.findUnique({ where: { tokenHash: sha256(token) } });
    if (!row || row.purpose !== "VERIFY_EMAIL" || row.usedAt || row.expiresAt < new Date()) {
      throw badRequest("Link verifikasi tidak valid atau sudah kedaluwarsa", "TOKEN_INVALID");
    }
    await prisma.$transaction([
      prisma.emailToken.update({ where: { id: row.id }, data: { usedAt: new Date() } }),
      prisma.user.update({ where: { id: row.userId }, data: { emailVerifiedAt: new Date() } }),
    ]);
    await logAuthEvent("EMAIL_VERIFIED", req, row.userId);
    res.json({ ok: true });
  }),
);

// POST /api/auth/resend-verification
authRouter.post(
  "/resend-verification",
  requireAuth,
  limiter(5),
  wrap(async (req, res) => {
    if (req.user!.emailVerified) throw badRequest("Email kamu sudah terverifikasi", "ALREADY_VERIFIED");
    await sendVerificationEmail(req.user!.id, req.user!.email, req.user!.displayName);
    res.json({ ok: true });
  }),
);

// POST /api/auth/forgot-password  (jawaban selalu sama supaya email tidak bisa ditebak)
authRouter.post(
  "/forgot-password",
  limiter(10),
  wrap(async (req, res) => {
    const { email } = parse(forgotSchema, req.body);
    const user = await prisma.user.findUnique({ where: { email }, select: { id: true, displayName: true, deletedAt: true } });
    if (user && !user.deletedAt) {
      const token = randomToken(32);
      await prisma.emailToken.create({
        data: {
          userId: user.id,
          purpose: "RESET_PASSWORD",
          tokenHash: sha256(token),
          expiresAt: new Date(Date.now() + config.emailTokenTtlMinutes * 60 * 1000),
        },
      });
      const link = `${config.FRONTEND_URL}/reset-password?token=${token}`;
      await sendMail(email, "Reset password MIYU", `Halo ${user.displayName},\n\nLink reset password (berlaku ${config.emailTokenTtlMinutes} menit):\n${link}\n\nJika bukan kamu, abaikan email ini.`);
    }
    res.json({ ok: true, message: "Jika email terdaftar, link reset sudah dikirim." });
  }),
);

// POST /api/auth/reset-password
authRouter.post(
  "/reset-password",
  limiter(20),
  wrap(async (req, res) => {
    const data = parse(resetSchema, req.body);
    assertStrongPassword(data.password);
    const row = await prisma.emailToken.findUnique({ where: { tokenHash: sha256(data.token) } });
    if (!row || row.purpose !== "RESET_PASSWORD" || row.usedAt || row.expiresAt < new Date()) {
      throw badRequest("Link reset tidak valid atau sudah kedaluwarsa", "TOKEN_INVALID");
    }
    const hash = await hashPassword(data.password);
    await prisma.$transaction([
      prisma.emailToken.update({ where: { id: row.id }, data: { usedAt: new Date() } }),
      prisma.user.update({
        where: { id: row.userId },
        data: { passwordHash: hash, mustChangePassword: false, emailVerifiedAt: new Date() },
      }),
      // Semua perangkat keluar setelah password diganti.
      prisma.session.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date() } }),
    ]);
    await logAuthEvent("PASSWORD_CHANGED", req, row.userId);
    res.json({ ok: true });
  }),
);

// POST /api/auth/change-password  (sesi lain dicabut, sesi ini tetap)
authRouter.post(
  "/change-password",
  requireAuth,
  requireVerified,
  wrap(async (req, res) => {
    const data = parse(changePasswordSchema, req.body);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id }, select: { passwordHash: true } });
    if (!(await verifyPassword(data.currentPassword, user.passwordHash))) {
      throw badRequest("Password saat ini salah", "INVALID_CREDENTIALS");
    }
    if (data.currentPassword === data.newPassword) throw badRequest("Password baru harus berbeda", "WEAK_PASSWORD");
    assertStrongPassword(data.newPassword);

    await prisma.$transaction([
      prisma.user.update({
        where: { id: req.user!.id },
        data: { passwordHash: await hashPassword(data.newPassword), mustChangePassword: false },
      }),
      prisma.session.updateMany({
        where: { userId: req.user!.id, revokedAt: null, NOT: { id: req.sessionId } },
        data: { revokedAt: new Date() },
      }),
    ]);
    await logAuthEvent("PASSWORD_CHANGED", req, req.user!.id);
    res.json({ ok: true });
  }),
);

// GET /api/auth/sessions  (daftar perangkat yang sedang login)
authRouter.get(
  "/sessions",
  requireAuth,
  wrap(async (req, res) => {
    const sessions = await prisma.session.findMany({
      where: { userId: req.user!.id, revokedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { lastUsedAt: "desc" },
      select: { id: true, deviceName: true, ip: true, createdAt: true, lastUsedAt: true },
    });
    res.json({ sessions: sessions.map((s) => ({ ...s, current: s.id === req.sessionId })) });
  }),
);

// DELETE /api/auth/sessions/:id  (keluarkan satu perangkat)
authRouter.delete(
  "/sessions/:id",
  requireAuth,
  wrap(async (req, res) => {
    const id = String(req.params.id);
    const result = await prisma.session.updateMany({
      where: { id, userId: req.user!.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (result.count === 0) throw notFound("Sesi tidak ditemukan");
    await logAuthEvent("SESSION_REVOKED", req, req.user!.id);
    if (id === req.sessionId) clearAuthCookies(res);
    res.json({ ok: true });
  }),
);

// DELETE /api/auth/sessions  (keluarkan semua perangkat lain)
authRouter.delete(
  "/sessions",
  requireAuth,
  wrap(async (req, res) => {
    await prisma.session.updateMany({
      where: { userId: req.user!.id, revokedAt: null, NOT: { id: req.sessionId } },
      data: { revokedAt: new Date() },
    });
    await logAuthEvent("SESSION_REVOKED", req, req.user!.id);
    res.json({ ok: true });
  }),
);

// GET /api/auth/activity  (riwayat login dan perubahan akun)
authRouter.get(
  "/activity",
  requireAuth,
  wrap(async (req, res) => {
    const events = await prisma.authEvent_Log.findMany({
      where: { userId: req.user!.id },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { id: true, event: true, ip: true, userAgent: true, createdAt: true },
    });
    res.json({ events });
  }),
);

// DELETE /api/auth/account  (hapus akun permanen, butuh verifikasi email dan password)
authRouter.delete(
  "/account",
  requireAuth,
  requireVerified,
  wrap(async (req, res: Response) => {
    const { password } = parse(deleteAccountSchema, req.body);
    if (req.user!.platformRole === "OWNER") throw forbidden("Akun owner tidak bisa dihapus dari sini", "OWNER_PROTECTED");
    const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id }, select: { passwordHash: true } });
    if (!(await verifyPassword(password, user.passwordHash))) throw badRequest("Password salah", "INVALID_CREDENTIALS");
    await prisma.user.delete({ where: { id: req.user!.id } });
    clearAuthCookies(res);
    res.json({ ok: true });
  }),
);
