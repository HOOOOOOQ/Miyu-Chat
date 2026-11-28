import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import type { Response } from "express";
import { config } from "../config";
import { badRequest } from "./http";

export const ACCESS_COOKIE = "miyu_access";
export const REFRESH_COOKIE = "miyu_refresh";

export const hashPassword = (password: string) => bcrypt.hash(password, 12);
export const verifyPassword = (password: string, hash: string) => bcrypt.compare(password, hash);

// Dummy hash dipakai saat email tidak ditemukan, supaya waktu respons login tetap mirip.
export const DUMMY_HASH = bcrypt.hashSync("miyu-dummy-password", 12);

export const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");

// Aturan kekuatan password: minimal 10 karakter, ada huruf besar, huruf kecil dan angka.
export function assertStrongPassword(password: string) {
  if (password.length < 10) throw badRequest("Password minimal 10 karakter", "WEAK_PASSWORD");
  if (password.length > 128) throw badRequest("Password maksimal 128 karakter", "WEAK_PASSWORD");
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) {
    throw badRequest("Password harus memuat huruf besar, huruf kecil, dan angka", "WEAK_PASSWORD");
  }
}

export function signAccessToken(userId: string, sessionId: string) {
  return jwt.sign({ sub: userId, sid: sessionId, typ: "access" }, config.JWT_SECRET, {
    expiresIn: config.accessTokenTtl,
    algorithm: "HS256",
  });
}

export function verifyAccessToken(token: string) {
  const payload = jwt.verify(token, config.JWT_SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload;
  if (payload.typ !== "access" || typeof payload.sub !== "string" || typeof payload.sid !== "string") {
    throw new Error("token type salah");
  }
  return { userId: payload.sub, sessionId: payload.sid };
}

// Refresh token berisi jti acak. Di database hanya disimpan hash-nya.
export function signRefreshToken(sessionId: string) {
  const jti = randomToken(24);
  const token = jwt.sign({ sid: sessionId, jti, typ: "refresh" }, config.JWT_REFRESH_SECRET, {
    expiresIn: `${config.refreshTokenTtlDays}d`,
    algorithm: "HS256",
  });
  return { token, hash: sha256(token) };
}

export function verifyRefreshToken(token: string) {
  const payload = jwt.verify(token, config.JWT_REFRESH_SECRET, { algorithms: ["HS256"] }) as jwt.JwtPayload;
  if (payload.typ !== "refresh" || typeof payload.sid !== "string") throw new Error("token type salah");
  return { sessionId: payload.sid };
}

export function setAuthCookies(res: Response, accessToken: string, refreshToken: string) {
  // Cookie Secure hanya jika frontend memakai https. Di IP:port http, cookie Secure tidak akan tersimpan browser.
  const base = { httpOnly: true, secure: config.FRONTEND_URL.startsWith("https://"), sameSite: "lax" as const };
  res.cookie(ACCESS_COOKIE, accessToken, { ...base, path: "/", maxAge: 15 * 60 * 1000 });
  res.cookie(REFRESH_COOKIE, refreshToken, {
    ...base,
    path: "/api/auth",
    maxAge: config.refreshTokenTtlDays * 24 * 60 * 60 * 1000,
  });
}

export function clearAuthCookies(res: Response) {
  res.clearCookie(ACCESS_COOKIE, { path: "/" });
  res.clearCookie(REFRESH_COOKIE, { path: "/api/auth" });
}

export function deviceNameFrom(userAgent: string | undefined) {
  const ua = userAgent ?? "";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "Perangkat";
  return `${browser} di ${os}`.slice(0, 120);
}
