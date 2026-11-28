import { prisma } from "./db";
import { config } from "./config";
import { hashPassword } from "./lib/security";

// Membuat akun owner awal dari .env jika belum ada. Owner tidak bisa dibuat lewat endpoint publik.
// Kalau owner sudah ada, password tidak pernah ditimpa dari .env.
export async function ensureOwner() {
  const existing = await prisma.user.findFirst({ where: { platformRole: "OWNER" }, select: { id: true, username: true } });
  if (existing) {
    console.log(`[seed] owner sudah ada: ${existing.username}`);
    return;
  }

  const taken = await prisma.user.findFirst({
    where: { OR: [{ username: config.OWNER_USERNAME }, { email: config.OWNER_EMAIL }] },
    select: { id: true },
  });
  if (taken) {
    console.error("[seed] username/email owner sudah dipakai akun biasa. Ubah OWNER_USERNAME atau OWNER_EMAIL di .env.");
    return;
  }

  if (config.OWNER_INITIAL_PASSWORD.length < 10) {
    console.warn("[seed] OWNER_INITIAL_PASSWORD pendek. Owner wajib menggantinya saat login pertama.");
  }

  await prisma.user.create({
    data: {
      username: config.OWNER_USERNAME,
      displayName: config.OWNER_USERNAME,
      email: config.OWNER_EMAIL,
      passwordHash: await hashPassword(config.OWNER_INITIAL_PASSWORD),
      platformRole: "OWNER",
      mustChangePassword: true,
      emailVerifiedAt: new Date(),
      isVerified: true,
    },
  });
  console.log(`[seed] akun owner dibuat: ${config.OWNER_USERNAME} (wajib ganti password saat login pertama)`);
}
