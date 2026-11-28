import type { Server as HttpServer } from "node:http";
import { Server } from "socket.io";
import { prisma } from "./db";
import { config } from "./config";
import { ACCESS_COOKIE, verifyAccessToken } from "./lib/security";
import { setIO, emitToUser } from "./lib/bus";
import { markDeliveredForUser, isMember } from "./routes/chat";

// Socket.IO: setiap user punya room "user:<id>". Event chat dikirim ke room ini.
export function attachRealtime(server: HttpServer) {
  const io = new Server(server, {
    cors: { origin: config.FRONTEND_URL, credentials: true },
  });
  setIO(io);

  // Autentikasi memakai cookie access token yang sama dengan REST API.
  io.use(async (socket, next) => {
    try {
      const cookieHeader = socket.handshake.headers.cookie ?? "";
      const match = cookieHeader.split(";").map((c) => c.trim()).find((c) => c.startsWith(`${ACCESS_COOKIE}=`));
      if (!match) return next(new Error("UNAUTHORIZED"));
      const { userId, sessionId } = verifyAccessToken(decodeURIComponent(match.slice(ACCESS_COOKIE.length + 1)));

      const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { revokedAt: true, expiresAt: true } });
      if (!session || session.revokedAt || session.expiresAt < new Date()) return next(new Error("SESSION_REVOKED"));

      socket.data.userId = userId;
      next();
    } catch {
      next(new Error("UNAUTHORIZED"));
    }
  });

  io.on("connection", async (socket) => {
    const userId = socket.data.userId as string;
    socket.join(`user:${userId}`);
    // Pesan yang menunggu sekarang dianggap terkirim ke perangkatnya.
    await markDeliveredForUser(userId).catch(() => undefined);

    // Mengetik: hanya diteruskan ke anggota lain dalam percakapan yang sama.
    socket.on("typing", async (payload: { conversationId?: string; typing?: boolean }) => {
      const conversationId = typeof payload?.conversationId === "string" ? payload.conversationId : "";
      if (!conversationId || !(await isMember(conversationId, userId))) return;
      const members = await prisma.conversationMember.findMany({ where: { conversationId }, select: { userId: true } });
      for (const m of members) {
        if (m.userId !== userId) {
          emitToUser(m.userId, "typing", { conversationId, userId, typing: payload.typing !== false });
        }
      }
    });

    socket.on("disconnect", async () => {
      const stillOnline = (await io.in(`user:${userId}`).fetchSockets()).length > 0;
      if (!stillOnline) {
        await prisma.user.update({ where: { id: userId }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
      }
    });
  });

  return io;
}
