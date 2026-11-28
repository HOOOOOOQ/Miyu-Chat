import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";
import { requireAuth, requireVerified } from "../middleware/auth";
import { badRequest, forbidden, notFound, parse, wrap } from "../lib/http";
import { emitToUser, getIO } from "../lib/bus";

// Chat pribadi. Semua izin dicek di backend: anggota percakapan, blokir, dan pengirim pesan.
export const chatRouter = Router();

const userPublic = {
  id: true,
  username: true,
  displayName: true,
  avatarUrl: true,
  bio: true,
  isVerified: true,
  lastSeenAt: true,
} as const;

const messageSelect = {
  id: true,
  conversationId: true,
  senderId: true,
  type: true,
  body: true,
  replyToId: true,
  forwardedFromId: true,
  createdAt: true,
  editedAt: true,
  deletedForEveryoneAt: true,
  receipts: { select: { userId: true, deliveredAt: true, readAt: true } },
} as const;

type MessageRow = {
  id: string;
  conversationId: string | null;
  senderId: string;
  type: string;
  body: string | null;
  replyToId: string | null;
  forwardedFromId: string | null;
  createdAt: Date;
  editedAt: Date | null;
  deletedForEveryoneAt: Date | null;
  receipts: { userId: string; deliveredAt: Date | null; readAt: Date | null }[];
};

// Status centang hanya untuk pengirim. "read" hanya muncul setelah penerima benar-benar membuka chat.
function statusOf(receipts: MessageRow["receipts"]) {
  if (receipts.length && receipts.every((r) => r.readAt)) return "read";
  if (receipts.length && receipts.every((r) => r.deliveredAt)) return "delivered";
  return "sent";
}

function dto(m: MessageRow, viewerId: string) {
  const mine = m.senderId === viewerId;
  return {
    id: m.id,
    conversationId: m.conversationId,
    senderId: m.senderId,
    type: m.type,
    body: m.deletedForEveryoneAt ? null : m.body,
    deleted: Boolean(m.deletedForEveryoneAt),
    replyToId: m.replyToId,
    forwardedFromId: m.forwardedFromId,
    createdAt: m.createdAt,
    editedAt: m.editedAt,
    mine,
    status: mine ? statusOf(m.receipts) : undefined,
  };
}

export async function isMember(conversationId: string, userId: string) {
  const m = await prisma.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
    select: { id: true },
  });
  return Boolean(m);
}

async function requireMember(conversationId: string, userId: string) {
  if (!(await isMember(conversationId, userId))) {
    throw notFound("Percakapan tidak ditemukan", "CONVERSATION_NOT_FOUND");
  }
}

async function isBlockedEitherWay(a: string, b: string) {
  const block = await prisma.block.findFirst({
    where: { OR: [{ blockerId: a, blockedId: b }, { blockerId: b, blockedId: a }] },
    select: { id: true },
  });
  return Boolean(block);
}

async function loadMessage(id: string) {
  return prisma.message.findUnique({ where: { id }, select: messageSelect });
}

async function broadcastMessage(conversationId: string, event: string, row: MessageRow) {
  const members = await prisma.conversationMember.findMany({ where: { conversationId }, select: { userId: true } });
  for (const m of members) {
    emitToUser(m.userId, event, { conversationId, message: dto(row, m.userId) });
  }
}

// Dipanggil saat user connect ke socket: pesan yang menunggu ditandai terkirim ke perangkatnya.
export async function markDeliveredForUser(userId: string) {
  const now = new Date();
  const receipts = await prisma.messageReceipt.findMany({
    where: { userId, deliveredAt: null, message: { senderId: { not: userId } } },
    select: { id: true, messageId: true, message: { select: { senderId: true, conversationId: true } } },
    take: 500,
  });
  if (!receipts.length) return;

  await prisma.messageReceipt.updateMany({ where: { id: { in: receipts.map((r) => r.id) } }, data: { deliveredAt: now } });

  const bySender = new Map<string, { conversationId: string | null; messageIds: string[] }>();
  for (const r of receipts) {
    const key = r.message.senderId;
    const entry = bySender.get(key) ?? { conversationId: r.message.conversationId, messageIds: [] };
    entry.messageIds.push(r.messageId);
    bySender.set(key, entry);
  }
  for (const [senderId, entry] of bySender) {
    emitToUser(senderId, "message:delivered", { ...entry, deliveredAt: now });
  }
}

const sendSchema = z.object({
  body: z.string().trim().min(1, "Pesan tidak boleh kosong").max(4000),
  replyToId: z.string().max(30).optional(),
});

const editSchema = z.object({ body: z.string().trim().min(1).max(4000) });

const createConversationSchema = z.object({ userId: z.string().min(1).max(30) });

// Cari user (tanpa diri sendiri dan yang diblokir).
chatRouter.get(
  "/users/search",
  requireAuth,
  wrap(async (req, res) => {
    const me = req.user!.id;
    const q = String(req.query.q ?? "").trim();
    if (q.length < 2) throw badRequest("Ketik minimal 2 karakter", "QUERY_TOO_SHORT");

    const blocks = await prisma.block.findMany({
      where: { OR: [{ blockerId: me }, { blockedId: me }] },
      select: { blockerId: true, blockedId: true },
    });
    const excluded = new Set(blocks.flatMap((b) => [b.blockerId, b.blockedId]));
    excluded.add(me);

    const users = await prisma.user.findMany({
      where: {
        status: "ACTIVE",
        deletedAt: null,
        OR: [{ username: { contains: q } }, { displayName: { contains: q } }],
      },
      select: userPublic,
      take: 30,
    });
    res.json({ users: users.filter((u) => !excluded.has(u.id)).slice(0, 20) });
  }),
);

// Daftar percakapan (default: belum diarsipkan).
chatRouter.get(
  "/conversations",
  requireAuth,
  wrap(async (req, res) => {
    const me = req.user!.id;
    const archived = req.query.archived === "1";
    const memberships = await prisma.conversationMember.findMany({
      where: { userId: me, archived },
      select: { conversationId: true, archived: true, mutedUntil: true },
    });

    const items = await Promise.all(
      memberships.map(async (m) => {
        const [peer, last, unread] = await Promise.all([
          prisma.conversationMember.findFirst({
            where: { conversationId: m.conversationId, userId: { not: me } },
            select: { user: { select: userPublic } },
          }),
          prisma.message.findFirst({
            where: { conversationId: m.conversationId },
            orderBy: { createdAt: "desc" },
            select: messageSelect,
          }),
          prisma.messageReceipt.count({
            where: { userId: me, readAt: null, message: { conversationId: m.conversationId, senderId: { not: me } } },
          }),
        ]);
        return {
          conversationId: m.conversationId,
          peer: peer?.user ?? null,
          archived: m.archived,
          mutedUntil: m.mutedUntil,
          unread,
          lastMessage: last ? dto(last, me) : null,
          sortAt: last?.createdAt ?? new Date(0),
        };
      }),
    );
    items.sort((a, b) => b.sortAt.getTime() - a.sortAt.getTime());
    res.json({ conversations: items.map(({ sortAt, ...rest }) => rest) });
  }),
);

// Buka atau buat percakapan pribadi dengan satu user.
chatRouter.post(
  "/conversations",
  requireAuth,
  requireVerified,
  wrap(async (req, res) => {
    const me = req.user!.id;
    const { userId } = parse(createConversationSchema, req.body);
    if (userId === me) throw badRequest("Tidak bisa chat dengan diri sendiri", "SELF_CHAT");

    const target = await prisma.user.findFirst({
      where: { id: userId, status: "ACTIVE", deletedAt: null },
      select: { id: true },
    });
    if (!target) throw notFound("User tidak ditemukan", "USER_NOT_FOUND");
    if (await isBlockedEitherWay(me, userId)) throw forbidden("Chat tidak bisa dibuka karena ada blokir", "BLOCKED");

    const existing = await prisma.conversation.findFirst({
      where: {
        kind: "DIRECT",
        AND: [{ members: { some: { userId: me } } }, { members: { some: { userId } } }],
      },
      select: { id: true },
    });
    if (existing) {
      await prisma.conversationMember.updateMany({
        where: { conversationId: existing.id, userId: me },
        data: { archived: false },
      });
      res.json({ conversationId: existing.id });
      return;
    }

    const created = await prisma.conversation.create({
      data: { kind: "DIRECT", members: { create: [{ userId: me }, { userId }] } },
      select: { id: true },
    });
    res.status(201).json({ conversationId: created.id });
  }),
);

// Ambil pesan (terbaru dulu dari server, dikirim urut lama -> baru). Pagination dengan ?before=ISO.
chatRouter.get(
  "/conversations/:id/messages",
  requireAuth,
  wrap(async (req, res) => {
    const me = req.user!.id;
    const conversationId = String(req.params.id);
    await requireMember(conversationId, me);

    const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
    let before: Date | undefined;
    if (req.query.before) {
      before = new Date(String(req.query.before));
      if (Number.isNaN(before.getTime())) throw badRequest("Format waktu 'before' salah", "BAD_BEFORE");
    }

    const rows = await prisma.message.findMany({
      where: { conversationId, ...(before ? { createdAt: { lt: before } } : {}) },
      orderBy: { createdAt: "desc" },
      take: limit,
      select: messageSelect,
    });

    const hidden = rows.length
      ? await prisma.messageHidden.findMany({
          where: { userId: me, messageId: { in: rows.map((r) => r.id) } },
          select: { messageId: true },
        })
      : [];
    const hiddenIds = new Set(hidden.map((h) => h.messageId));

    res.json({
      messages: rows.filter((r) => !hiddenIds.has(r.id)).reverse().map((r) => dto(r, me)),
      hasMore: rows.length === limit,
    });
  }),
);

// Kirim pesan teks.
chatRouter.post(
  "/conversations/:id/messages",
  requireAuth,
  requireVerified,
  wrap(async (req, res) => {
    const me = req.user!.id;
    const conversationId = String(req.params.id);
    const input = parse(sendSchema, req.body);
    await requireMember(conversationId, me);

    const others = await prisma.conversationMember.findMany({
      where: { conversationId, userId: { not: me } },
      select: { userId: true },
    });
    for (const o of others) {
      if (await isBlockedEitherWay(me, o.userId)) throw forbidden("Pesan tidak terkirim karena ada blokir", "BLOCKED");
    }

    if (input.replyToId) {
      const reply = await prisma.message.findFirst({ where: { id: input.replyToId, conversationId }, select: { id: true } });
      if (!reply) throw badRequest("Pesan yang dibalas tidak ditemukan", "REPLY_NOT_FOUND");
    }

    const message = await prisma.message.create({
      data: {
        conversationId,
        senderId: me,
        type: "TEXT",
        body: input.body,
        replyToId: input.replyToId ?? null,
        receipts: { create: others.map((o) => ({ userId: o.userId })) },
      },
      select: { id: true },
    });
    await prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: new Date() } });
    // Chat yang diarsipkan kembali muncul untuk penerima.
    await prisma.conversationMember.updateMany({
      where: { conversationId, userId: { not: me } },
      data: { archived: false },
    });

    // Penerima yang sedang online dianggap sudah menerima (terkirim), belum tentu sudah membaca.
    const now = new Date();
    for (const o of others) {
      const sockets = await getIO()?.in(`user:${o.userId}`).fetchSockets();
      if (sockets?.length) {
        await prisma.messageReceipt.updateMany({
          where: { messageId: message.id, userId: o.userId },
          data: { deliveredAt: now },
        });
      }
    }

    const row = await loadMessage(message.id);
    if (row) await broadcastMessage(conversationId, "message:new", row);
    res.status(201).json({ message: row ? dto(row, me) : null });
  }),
);

// Tandai pesan dari lawan bicara sebagai sudah dibaca. Klien hanya memanggil ini saat chat benar-benar terbuka.
chatRouter.post(
  "/conversations/:id/read",
  requireAuth,
  wrap(async (req, res) => {
    const me = req.user!.id;
    const conversationId = String(req.params.id);
    await requireMember(conversationId, me);

    const unread = await prisma.messageReceipt.findMany({
      where: { userId: me, readAt: null, message: { conversationId, senderId: { not: me } } },
      select: { id: true, messageId: true, message: { select: { senderId: true } } },
    });
    const now = new Date();
    if (unread.length) {
      const ids = unread.map((r) => r.id);
      await prisma.messageReceipt.updateMany({ where: { id: { in: ids }, deliveredAt: null }, data: { deliveredAt: now } });
      await prisma.messageReceipt.updateMany({ where: { id: { in: ids } }, data: { readAt: now } });

      const byPeer = new Map<string, string[]>();
      for (const r of unread) {
        const list = byPeer.get(r.message.senderId) ?? [];
        list.push(r.messageId);
        byPeer.set(r.message.senderId, list);
      }
      for (const [peer, messageIds] of byPeer) {
        emitToUser(peer, "message:read", { conversationId, messageIds, readAt: now });
      }
    }
    await prisma.conversationMember.updateMany({ where: { conversationId, userId: me }, data: { lastReadAt: now } });
    res.json({ ok: true, count: unread.length });
  }),
);

// Edit pesan teks sendiri.
chatRouter.patch(
  "/messages/:id",
  requireAuth,
  requireVerified,
  wrap(async (req, res) => {
    const me = req.user!.id;
    const input = parse(editSchema, req.body);
    const msg = await prisma.message.findUnique({ where: { id: String(req.params.id) }, select: { id: true, senderId: true, conversationId: true, type: true, deletedForEveryoneAt: true } });
    if (!msg || !msg.conversationId) throw notFound("Pesan tidak ditemukan", "MESSAGE_NOT_FOUND");
    if (msg.senderId !== me) throw forbidden("Hanya pengirim yang bisa mengedit pesan", "NOT_SENDER");
    if (msg.deletedForEveryoneAt) throw badRequest("Pesan yang sudah dihapus tidak bisa diedit", "MESSAGE_DELETED");
    if (msg.type !== "TEXT") throw badRequest("Hanya pesan teks yang bisa diedit", "NOT_EDITABLE");

    await prisma.message.update({ where: { id: msg.id }, data: { body: input.body, editedAt: new Date() } });
    const row = await loadMessage(msg.id);
    if (row && msg.conversationId) await broadcastMessage(msg.conversationId, "message:updated", row);
    res.json({ message: row ? dto(row, me) : null });
  }),
);

// Hapus pesan: scope=me (hanya untuk saya) atau scope=everyone (untuk semua, hanya pengirim).
chatRouter.delete(
  "/messages/:id",
  requireAuth,
  wrap(async (req, res) => {
    const me = req.user!.id;
    const messageId = String(req.params.id);
    const scope = String(req.query.scope ?? "me");
    const msg = await prisma.message.findUnique({ where: { id: messageId }, select: { id: true, senderId: true, conversationId: true } });
    if (!msg || !msg.conversationId) throw notFound("Pesan tidak ditemukan", "MESSAGE_NOT_FOUND");
    await requireMember(msg.conversationId, me);

    if (scope === "everyone") {
      if (msg.senderId !== me) throw forbidden("Hanya pengirim yang bisa menghapus untuk semua", "NOT_SENDER");
      await prisma.message.update({ where: { id: messageId }, data: { deletedForEveryoneAt: new Date(), body: null } });
      const row = await loadMessage(messageId);
      if (row) await broadcastMessage(msg.conversationId, "message:updated", row);
    } else if (scope === "me") {
      await prisma.messageHidden.upsert({
        where: { messageId_userId: { messageId, userId: me } },
        create: { messageId, userId: me },
        update: {},
      });
    } else {
      throw badRequest("scope harus 'me' atau 'everyone'", "BAD_SCOPE");
    }
    res.json({ ok: true });
  }),
);
