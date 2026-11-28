import { PrismaClient } from "@prisma/client";

// Satu koneksi Prisma untuk seluruh app. Limit koneksi MySQL panel kecil (10),
// jadi jangan membuat PrismaClient baru di tempat lain.
export const prisma = new PrismaClient({
  log: ["warn", "error"],
});
