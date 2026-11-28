import type { Request, Response } from "express";
import { prisma } from "../db";
import { config } from "../config";
import { deviceNameFrom, randomToken, setAuthCookies, signAccessToken, signRefreshToken } from "./security";

// Catat kejadian login/logout untuk halaman "Aktivitas login".
export async function logAuthEvent(
  event: "LOGIN_SUCCESS" | "LOGIN_FAILED" | "LOGOUT" | "PASSWORD_CHANGED" | "SESSION_REVOKED" | "EMAIL_VERIFIED",
  req: Request,
  userId: string | null,
) {
  await prisma.authEvent_Log.create({
    data: {
      userId,
      event,
      ip: (req.ip ?? "").slice(0, 64) || null,
      userAgent: (req.headers["user-agent"] ?? "").slice(0, 255) || null,
    },
  });
}

// Buat sesi baru (satu per perangkat) lalu pasang cookie access dan refresh.
export async function createSession(req: Request, res: Response, userId: string) {
  // Id sesi dibuat di sini supaya bisa dimasukkan ke refresh token sebelum disimpan.
  const sessionId = randomToken(18);
  const refresh = signRefreshToken(sessionId);
  const expiresAt = new Date(Date.now() + config.refreshTokenTtlDays * 24 * 60 * 60 * 1000);

  await prisma.session.create({
    data: {
      id: sessionId,
      userId,
      refreshTokenHash: refresh.hash,
      deviceName: deviceNameFrom(req.headers["user-agent"]),
      ip: (req.ip ?? "").slice(0, 64) || null,
      userAgent: (req.headers["user-agent"] ?? "").slice(0, 255) || null,
      expiresAt,
    },
  });

  setAuthCookies(res, signAccessToken(userId, sessionId), refresh.token);
  return sessionId;
}
