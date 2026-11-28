import type { NextFunction, Request, Response } from "express";
import { prisma } from "../db";
import { ACCESS_COOKIE, verifyAccessToken } from "../lib/security";
import { forbidden, unauthorized, wrap } from "../lib/http";

export type AuthUser = {
  id: string;
  username: string;
  displayName: string;
  email: string;
  platformRole: "OWNER" | "ADMIN" | "USER";
  mustChangePassword: boolean;
  emailVerified: boolean;
  isVerified: boolean;
};

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      sessionId?: string;
    }
  }
}

// Ambil token dari cookie HttpOnly. Header Bearer juga diterima untuk klien API.
export function readAccessToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7);
  return req.cookies?.[ACCESS_COOKIE];
}

// Wajib login. Sesi yang dicabut atau akun yang diblokir langsung ditolak.
export const requireAuth = wrap(async (req: Request, _res: Response, next: NextFunction) => {
  const token = readAccessToken(req);
  if (!token) throw unauthorized();

  let payload: { userId: string; sessionId: string };
  try {
    payload = verifyAccessToken(token);
  } catch {
    throw unauthorized("Token habis, silakan refresh", "TOKEN_EXPIRED");
  }

  const session = await prisma.session.findUnique({
    where: { id: payload.sessionId },
    select: { revokedAt: true, expiresAt: true, userId: true },
  });
  if (!session || session.revokedAt || session.expiresAt < new Date() || session.userId !== payload.userId) {
    throw unauthorized("Sesi sudah berakhir, silakan login lagi", "SESSION_REVOKED");
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.userId },
    select: {
      id: true,
      username: true,
      displayName: true,
      email: true,
      platformRole: true,
      status: true,
      mustChangePassword: true,
      emailVerifiedAt: true,
      isVerified: true,
      deletedAt: true,
    },
  });
  if (!user || user.deletedAt) throw unauthorized("Akun tidak ditemukan", "ACCOUNT_NOT_FOUND");
  if (user.status !== "ACTIVE") throw forbidden("Akun kamu sedang disuspend atau diblokir", "ACCOUNT_RESTRICTED");

  req.sessionId = payload.sessionId;
  req.user = {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    email: user.email,
    platformRole: user.platformRole,
    mustChangePassword: user.mustChangePassword,
    emailVerified: Boolean(user.emailVerifiedAt),
    isVerified: user.isVerified,
  };

  // Owner dan user yang belum ganti password awal hanya boleh akses endpoint akun.
  if (user.mustChangePassword && !req.path.startsWith("/change-password") && !req.path.startsWith("/me") && !req.path.startsWith("/logout")) {
    throw forbidden("Kamu harus mengganti password awal dulu", "PASSWORD_CHANGE_REQUIRED");
  }

  next();
});

// Aksi sensitif (ganti password, hapus akun, dll.) hanya untuk email yang sudah diverifikasi.
export function requireVerified(req: Request, _res: Response, next: NextFunction) {
  if (!req.user?.emailVerified) {
    next(forbidden("Verifikasi email dulu sebelum melakukan aksi ini", "EMAIL_NOT_VERIFIED"));
    return;
  }
  next();
}

// Hanya role yang diberikan backend. Client tidak bisa mengirim role sendiri.
export function requirePlatformRole(...roles: Array<"OWNER" | "ADMIN">) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const role = req.user?.platformRole;
    if (!role || (role !== "OWNER" && !roles.includes(role as "OWNER" | "ADMIN"))) {
      next(forbidden("Hanya admin platform yang bisa mengakses ini", "NOT_PLATFORM_ADMIN"));
      return;
    }
    next();
  };
}
