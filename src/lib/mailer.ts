import nodemailer from "nodemailer";
import { config } from "../config";

let transporter: nodemailer.Transporter | null = null;

function getTransporter() {
  if (!config.smtpEnabled) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: config.SMTP_HOST,
      port: config.SMTP_PORT,
      secure: config.SMTP_PORT === 465,
      auth: config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } : undefined,
    });
  }
  return transporter;
}

// Kirim email. Kalau SMTP belum diisi, link ditulis ke console supaya fitur tetap bisa diuji.
export async function sendMail(to: string, subject: string, text: string) {
  const t = getTransporter();
  if (!t) {
    console.log(`[mail:dev] SMTP belum diatur. Untuk ${to} | ${subject}\n${text}`);
    return;
  }
  try {
    await t.sendMail({ from: config.SMTP_FROM || config.SMTP_USER || "no-reply@miyu.local", to, subject, text });
  } catch (err) {
    // Gagal kirim email tidak boleh membuat request gagal total.
    console.error("[mail] gagal kirim email:", err);
  }
}
