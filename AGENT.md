# MIYU – catatan project

## Ringkasan
- Backend MIYU (Express 5 + Socket.IO + Prisma 6 + MySQL s2803_web) di panel Bun (ghcr.io/parkervcp/yolks:bun_latest). Tidak ada Node.js di image ini (available_node_versions kosong).
- Entry: index.ts -> src/server.ts. Startup variable MAIN_FILE = index.ts (sudah diset).
- Port: listen 0.0.0.0:3000 (PORT/SERVER_PORT). Publik: http://163.52.135.176:10189. FRONTEND_URL = alamat publik itu.
- Frontend Next.js BELUM dibuat. Chat, grup, channel, verifikasi, dashboard owner BELUM dibuat.

## Struktur
- prisma/schema.prisma: semua model (User, Session, AuthEvent_Log -> tabel auth_events, EmailToken, Contact, Block, Report, Conversation, ConversationMember, Group, GroupMember, GroupJoinRequest, Channel, ChannelMember, ChannelPost, PollOption, PollVote, ChannelPostReaction, Message, Attachment, MessageReaction, MessageReceipt, MessageHidden, MessageStar, Notification, VerificationRequest, AdminAuditLog).
- prisma/migrations/0001_init (sudah diterapkan). Perubahan schema: buat migrasi baru (prisma migrate diff ... lalu migrate deploy).
- src/config.ts (validasi .env zod), src/db.ts (satu PrismaClient, limit 10 koneksi MySQL), src/seed.ts (owner dari .env, mustChangePassword true), src/realtime.ts (Socket.IO auth via cookie miyu_access, room user:<id>), src/server.ts.
- src/routes/auth.ts: register, login, refresh (rotasi, deteksi reuse), logout, me, verify-email, resend-verification, forgot-password, reset-password, change-password, sessions (list/hapus/hapus semua lain), activity, DELETE account.
- src/middleware/auth.ts: requireAuth (cookie HttpOnly miyu_access atau Bearer), requireVerified, requirePlatformRole. Gate PASSWORD_CHANGE_REQUIRED untuk mustChangePassword.
- src/lib/security.ts: bcryptjs (bukan native bcrypt), JWT HS256, cookie refresh path /api/auth. Cookie Secure hanya jika FRONTEND_URL https.
- src/lib/mailer.ts: nodemailer; jika SMTP kosong, link verifikasi dicetak ke console.

## Aturan
- Password: min 10, huruf besar, kecil, angka. Owner awal boleh pendek tapi wajib diganti.
- Jangan kirim passwordHash ke client. Gunakan publicUser/userSelect.
- Limiter login/register/forgot aktif.
- .env: DATABASE_URL, JWT_SECRET, JWT_REFRESH_SECRET, OWNER_*, SMTP_* (kosong). Jangan commit .env.
- .gitignore: node_modules, .env, uploads.

## Catatan
- Test login owner: jangan tampilkan password. Pertama kali login owner harus ganti password.
- Belum ada: sharp (resize foto), multer endpoint upload, Redis, Playwright/Vitest.
- Hapus akun user cascade ke pesan milik user itu di percakapan lain (perlu dipikirkan saat fase chat).
