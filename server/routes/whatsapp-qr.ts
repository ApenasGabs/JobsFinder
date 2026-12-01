import crypto from "node:crypto";
import { Request, Response, Router } from "express";
import type { WhatsAppStatus } from "../types.js";

export type QrStatusSnapshot = Pick<WhatsAppStatus, "status" | "qrCode">;

export interface WhatsAppQrRouterOptions {
  getStatus: () => QrStatusSnapshot;
  /** Quando definido, exige ?token= ou Authorization: Bearer com este valor. */
  accessToken?: string;
}

const PNG_DATA_URL_PREFIX = "data:image/png;base64,";

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch);

/** Compara segredos em tempo constante via hash SHA-256. */
export const tokensMatch = (provided: string, expected: string): boolean => {
  if (!provided || !expected) return false;
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
};

const extractRequestToken = (req: Request): string => {
  const authHeader = req.get("authorization") ?? "";
  if (authHeader.startsWith("Bearer ")) return authHeader.slice(7).trim();
  const queryToken = req.query.token;
  return typeof queryToken === "string" ? queryToken : "";
};

/** Converte o DataURL PNG gerado pelo WhatsAppBot em Buffer (null se invalido). */
export const decodePngDataUrl = (dataUrl: string | null): Buffer | null => {
  if (!dataUrl || !dataUrl.startsWith(PNG_DATA_URL_PREFIX)) return null;
  const buffer = Buffer.from(dataUrl.slice(PNG_DATA_URL_PREFIX.length), "base64");
  return buffer.length > 0 ? buffer : null;
};

export const buildQrPage = (snapshot: QrStatusSnapshot, token: string): string => {
  const tokenQuery = token ? `token=${encodeURIComponent(token)}&` : "";
  let body: string;

  if (snapshot.status === "connected") {
    body = "<p>✅ WhatsApp conectado. Nenhum QR Code pendente.</p>";
  } else if (snapshot.qrCode) {
    body = [
      `<img src="/qr.png?${escapeHtml(tokenQuery)}v=${Date.now()}" alt="QR Code de pareamento do WhatsApp" width="320" height="320">`,
      "<p>Abra o WhatsApp &gt; Aparelhos conectados &gt; Conectar um aparelho.</p>",
      "<p><small>O QR muda a cada ~20s; a página atualiza sozinha.</small></p>",
    ].join("\n");
  } else {
    body = `<p>⏳ Aguardando QR Code... (status: ${escapeHtml(snapshot.status)})</p>`;
  }

  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="5">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QueroVagas — Pareamento WhatsApp</title>
<style>body{font-family:system-ui,sans-serif;text-align:center;margin:0;padding:2rem 1rem;background:#111;color:#eee}img{background:#fff;padding:8px;border-radius:8px;max-width:100%;height:auto;box-sizing:border-box}</style>
</head>
<body>
<h1>QueroVagas — Pareamento WhatsApp</h1>
${body}
</body>
</html>`;
};

/**
 * Rotas dedicadas de pareamento: GET /qr (pagina com auto-refresh) e GET /qr.png.
 * O QR concede acesso total a conta, por isso respeita WHATSAPP_QR_TOKEN quando definido.
 */
export const createWhatsAppQrRouter = ({
  getStatus,
  accessToken = "",
}: WhatsAppQrRouterOptions): Router => {
  const router = Router();

  router.use(["/qr", "/qr.png"], (req: Request, res: Response, next) => {
    res.set("Cache-Control", "no-store");
    if (accessToken && !tokensMatch(extractRequestToken(req), accessToken)) {
      res.status(401).json({
        ok: false,
        error: "Informe o WHATSAPP_QR_TOKEN via ?token= ou Authorization: Bearer.",
      });
      return;
    }
    next();
  });

  router.get("/qr", (req: Request, res: Response) => {
    res.type("html").send(buildQrPage(getStatus(), extractRequestToken(req)));
  });

  router.get("/qr.png", (_req: Request, res: Response) => {
    const png = decodePngDataUrl(getStatus().qrCode);
    if (!png) {
      res.status(404).json({ ok: false, error: "Nenhum QR Code pendente." });
      return;
    }
    res.type("png").send(png);
  });

  return router;
};
