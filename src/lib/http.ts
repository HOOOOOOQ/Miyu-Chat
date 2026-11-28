import type { NextFunction, Request, Response } from "express";
import { ZodError, type ZodType } from "zod";

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, code = "BAD_REQUEST") => new HttpError(400, code, message);
export const unauthorized = (message = "Sesi tidak valid, silakan login lagi", code = "UNAUTHORIZED") =>
  new HttpError(401, code, message);
export const forbidden = (message = "Kamu tidak punya izin untuk aksi ini", code = "FORBIDDEN") =>
  new HttpError(403, code, message);
export const notFound = (message = "Data tidak ditemukan", code = "NOT_FOUND") => new HttpError(404, code, message);
export const conflict = (message: string, code = "CONFLICT") => new HttpError(409, code, message);

// Membungkus handler async agar error otomatis masuk ke errorHandler.
export const wrap =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) => {
    fn(req, res, next).catch(next);
  };

// Validasi body/query/params dengan Zod. Hasilnya dikembalikan dalam bentuk typed.
export function parse<T>(schema: ZodType<T>, data: unknown): T {
  const result = schema.safeParse(data);
  if (!result.success) {
    const first = result.error.issues[0];
    const field = first.path.join(".") || "data";
    throw badRequest(`${field}: ${first.message}`, "VALIDATION_ERROR");
  }
  return result.data;
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({ error: { code: "VALIDATION_ERROR", message: err.issues[0]?.message ?? "Data tidak valid" } });
    return;
  }
  // Error multer (upload terlalu besar, dll.)
  if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "LIMIT_FILE_SIZE") {
    res.status(413).json({ error: { code: "FILE_TOO_LARGE", message: "Ukuran file terlalu besar" } });
    return;
  }
  // Jangan bocorkan detail internal ke client.
  console.error("[error]", err);
  res.status(500).json({ error: { code: "INTERNAL", message: "Terjadi kesalahan di server" } });
}
