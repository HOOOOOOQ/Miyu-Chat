import type { Server } from "socket.io";

// Referensi Socket.IO global supaya route REST bisa mengirim event real-time.
let io: Server | null = null;

export function setIO(server: Server) {
  io = server;
}

export function getIO(): Server | null {
  return io;
}

export function emitToUser(userId: string, event: string, payload: unknown) {
  io?.to(`user:${userId}`).emit(event, payload);
}
