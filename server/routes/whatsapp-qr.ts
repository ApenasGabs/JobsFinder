import crypto from "node:crypto";
import { Request, Response, Router } from "express";
import type { WhatsAppStatus } from "../types.js";

export type QrStatusSnapshot = Pick<WhatsAppStatus, "status" | "qrCode"> &
  Partial<
    Pick<
      WhatsAppStatus,
      | "botNumber"
      | "failedReconnectAttempts"
      | "reconnectAttempts"
      | "lastDisconnectCode"
      | "lastDisconnectReason"
      | "loggedOut"
      | "isResetting"
    >
  >;

export interface WhatsAppQrRouterOptions {
  getStatus: () => QrStatusSnapshot;
  /** Quando definido, exige ?token= ou Authorization: Bearer com este valor. */
  accessToken?: string;
}

export interface WhatsAppSessionRouterOptions {
  getStatus: () => WhatsAppStatus;
  resetSession: () => Promise<{
    removedEntries: number;
    status: WhatsAppStatus;
  }>;
  reconnect: () => Promise<{
    alreadyConnected: boolean;
    status: WhatsAppStatus;
  }>;
  /** Quando definido, protege POST /api/whatsapp/reset-session e /reconnect. */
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

export const extractRequestToken = (req: Request): string => {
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

const isBusyError = (err: unknown): boolean => {
  if (!err || typeof err !== "object") return false;
  const candidate = err as { statusCode?: unknown; name?: unknown };
  return (
    candidate.statusCode === 409 ||
    candidate.name === "WhatsAppSessionBusyError"
  );
};

const formatStatusLabel = (snapshot: QrStatusSnapshot): string => {
  if (snapshot.isResetting) return "Resetando sessão";
  if (snapshot.status === "connected") return "Conectado";
  if (snapshot.status === "connecting") return "Conectando";
  return "Desconectado";
};

export const buildQrPage = (snapshot: QrStatusSnapshot, token: string): string => {
  const tokenQuery = token ? `token=${encodeURIComponent(token)}&` : "";
  const failedAttempts = Math.max(
    0,
    snapshot.failedReconnectAttempts ?? snapshot.reconnectAttempts ?? 0,
  );
  const isConnected = snapshot.status === "connected";
  const isResetting = Boolean(snapshot.isResetting);
  const isLoggedOut = Boolean(snapshot.loggedOut);
  const hasDisconnectDiag =
    !isConnected &&
    (isLoggedOut ||
      snapshot.lastDisconnectCode !== null &&
        snapshot.lastDisconnectCode !== undefined ||
      Boolean(snapshot.lastDisconnectReason));

  const statusBadgeClass = isConnected
    ? "badge badge-ok"
    : isLoggedOut || failedAttempts > 0
      ? "badge badge-err"
      : "badge badge-info";

  const attemptsBadgeClass =
    failedAttempts > 0 ? "badge badge-warn" : "badge badge-neutral";

  const diagParts: string[] = [];
  if (hasDisconnectDiag) {
    const codeLabel =
      snapshot.lastDisconnectCode !== null &&
      snapshot.lastDisconnectCode !== undefined
        ? `Código ${escapeHtml(String(snapshot.lastDisconnectCode))}`
        : "Falha de sessão";
    const reasonText = snapshot.lastDisconnectReason
      ? escapeHtml(snapshot.lastDisconnectReason)
      : isLoggedOut
        ? "Sessão desconectada/logout. Apague a sessão antiga e gere um novo QR Code."
        : "Conexão interrompida.";
    diagParts.push(
      `<div class="alert" role="alert"><strong>${codeLabel}</strong><p>${reasonText}</p></div>`,
    );
  }

  let body: string;
  if (isConnected) {
    const numberInfo = snapshot.botNumber
      ? `<p class="muted">Número ativo: <strong>+${escapeHtml(snapshot.botNumber)}</strong></p>`
      : "";
    body = `<p class="status-msg ok">✅ WhatsApp conectado. Nenhum QR Code pendente.</p>${numberInfo}`;
  } else if (isResetting) {
    body = `<p class="status-msg">🔄 Limpando sessão antiga e preparando novo QR Code...</p>`;
  } else if (snapshot.qrCode) {
    body = [
      `<div class="qr-box"><img src="/qr.png?${escapeHtml(tokenQuery)}v=${Date.now()}" alt="QR Code de pareamento do WhatsApp" width="320" height="320"></div>`,
      "<p>Abra o WhatsApp &gt; Aparelhos conectados &gt; Conectar um aparelho.</p>",
      "<p class=\"muted\"><small>O QR muda a cada ~20s; a página atualiza sozinha.</small></p>",
    ].join("\n");
  } else if (isLoggedOut) {
    body = [
      `<p class="status-msg err">⚠️ Sessão encerrada por logout (401).</p>`,
      `<p class="muted">A sessão antiga não reconecta sozinha. Clique em <strong>Apagar sessão antiga e gerar novo QR</strong> abaixo.</p>`,
    ].join("\n");
  } else if (failedAttempts > 0) {
    body = [
      `<p class="status-msg warn">⚠️ Reconexão falhou ${failedAttempts} vez(es).</p>`,
      `<p class="muted">Você pode tentar reconectar preservando a sessão ou apagar a sessão antiga para gerar um novo QR Code.</p>`,
    ].join("\n");
  } else {
    body = `<p class="status-msg">⏳ Aguardando QR Code... (status: ${escapeHtml(snapshot.status)})</p>`;
  }

  const disabledAttr = isResetting ? " disabled" : "";
  const actionsHtml = isConnected
    ? `<div class="actions">
  <button type="button" id="btn-reset" class="btn btn-danger" data-action="reset" data-confirm="Deseja desconectar o número atual, apagar a sessão salva e gerar um novo QR Code?"${disabledAttr}>Desconectar / Trocar número</button>
</div>`
    : `<div class="actions">
  <button type="button" id="btn-reset" class="btn btn-danger" data-action="reset" data-confirm="Deseja apagar a sessão antiga do WhatsApp (auth_baileys) e gerar um novo QR Code?"${disabledAttr}>Apagar sessão antiga e gerar novo QR</button>
  <button type="button" id="btn-reconnect" class="btn btn-secondary" data-action="reconnect"${disabledAttr}>Tentar reconectar</button>
</div>`;

  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta http-equiv="refresh" content="5">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QueroVagas — Pareamento WhatsApp</title>
<style>
*,*::before,*::after{box-sizing:border-box}
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;text-align:center;margin:0;padding:1.5rem 1rem;background:#0f172a;color:#f1f5f9;min-height:100vh;display:flex;align-items:center;justify-content:center}
.card{width:100%;max-width:460px;background:#1e293b;border:1px solid #334155;border-radius:14px;padding:1.5rem 1.25rem;box-shadow:0 12px 32px rgba(0,0,0,.35)}
h1{font-size:1.25rem;margin:0 0 1rem;line-height:1.3}
.meta{display:flex;flex-wrap:wrap;justify-content:center;gap:.5rem;margin-bottom:1rem}
.badge{display:inline-flex;align-items:center;padding:.3rem .65rem;border-radius:999px;font-size:.8rem;font-weight:600;border:1px solid transparent}
.badge-ok{background:rgba(16,185,129,.15);color:#34d399;border-color:rgba(16,185,129,.35)}
.badge-info{background:rgba(59,130,246,.15);color:#60a5fa;border-color:rgba(59,130,246,.35)}
.badge-warn{background:rgba(245,158,11,.15);color:#fbbf24;border-color:rgba(245,158,11,.35)}
.badge-err{background:rgba(239,68,68,.15);color:#f87171;border-color:rgba(239,68,68,.35)}
.badge-neutral{background:#0f172a;color:#cbd5e1;border-color:#334155}
.alert{text-align:left;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.35);color:#fecaca;border-radius:10px;padding:.75rem .9rem;margin-bottom:1rem;font-size:.85rem}
.alert strong{display:block;margin-bottom:.25rem;color:#fca5a5}
.alert p{margin:0;line-height:1.4}
.qr-box{display:inline-block;background:#fff;padding:10px;border-radius:10px;margin:.5rem 0 1rem;max-width:100%}
img{display:block;max-width:100%;height:auto;border-radius:4px}
.status-msg{font-size:.98rem;margin:.75rem 0}
.status-msg.ok{color:#34d399;font-weight:600}
.status-msg.err{color:#f87171;font-weight:600}
.status-msg.warn{color:#fbbf24;font-weight:600}
.muted{color:#94a3b8;font-size:.86rem;line-height:1.45}
.actions{display:flex;flex-direction:column;gap:.65rem;margin-top:1.25rem}
.btn{width:100%;min-height:44px;padding:.65rem 1rem;border-radius:9px;font-size:.9rem;font-weight:600;cursor:pointer;border:1px solid transparent;transition:opacity .15s,background .15s}
.btn:disabled{opacity:.55;cursor:not-allowed}
.btn-danger{background:#dc2626;color:#fff;border-color:#ef4444}
.btn-danger:hover:not(:disabled){background:#b91c1c}
.btn-secondary{background:#0f172a;color:#e2e8f0;border-color:#475569}
.btn-secondary:hover:not(:disabled){background:#334155}
.feedback{margin-top:.85rem;font-size:.84rem;min-height:1.2em;color:#93c5fd}
.feedback.err{color:#fca5a5}
.feedback.ok{color:#6ee7b7}
@media (min-width:640px){.card{padding:1.75rem 1.5rem}}
</style>
</head>
<body>
<main class="card">
<h1>QueroVagas — Pareamento WhatsApp</h1>
<div class="meta">
  <span class="${statusBadgeClass}">Status: ${escapeHtml(formatStatusLabel(snapshot))}</span>
  <span class="${attemptsBadgeClass}" id="failed-attempts-badge">Tentativas falhas de reconexão: ${failedAttempts}</span>
</div>
${diagParts.join("\n")}
${body}
${actionsHtml}
<p id="action-feedback" class="feedback" role="status" aria-live="polite"></p>
</main>
<script>
(function(){
  var feedback = document.getElementById("action-feedback");
  var buttons = Array.prototype.slice.call(document.querySelectorAll("button[data-action]"));
  function setFeedback(text, kind) {
    if (!feedback) return;
    feedback.textContent = text;
    feedback.className = "feedback" + (kind ? " " + kind : "");
  }
  function setBusy(busy) {
    buttons.forEach(function(btn){ btn.disabled = busy; });
  }
  function getToken() {
    try {
      return new URLSearchParams(window.location.search).get("token") || "";
    } catch (e) {
      return "";
    }
  }
  buttons.forEach(function(btn){
    btn.addEventListener("click", function(){
      var action = btn.getAttribute("data-action");
      var confirmMsg = btn.getAttribute("data-confirm");
      if (confirmMsg && !window.confirm(confirmMsg)) return;
      var endpoint = action === "reset" ? "/api/whatsapp/reset-session" : "/api/whatsapp/reconnect";
      var headers = { "Content-Type": "application/json" };
      var token = getToken();
      if (token) headers["Authorization"] = "Bearer " + token;
      setBusy(true);
      setFeedback(action === "reset" ? "Apagando sessão antiga e gerando novo QR..." : "Solicitando reconexão...", "");
      fetch(endpoint, { method: "POST", headers: headers })
        .then(function(res){
          return res.json().catch(function(){ return {}; }).then(function(data){
            return { ok: res.ok, status: res.status, data: data };
          });
        })
        .then(function(result){
          if (result.ok) {
            setFeedback(result.data.message || "Operação concluída. Atualizando...", "ok");
            setTimeout(function(){ window.location.reload(); }, 1200);
          } else {
            setBusy(false);
            setFeedback(result.data.error || ("Falha na solicitação (HTTP " + result.status + ")."), "err");
          }
        })
        .catch(function(){
          setBusy(false);
          setFeedback("Erro de comunicação com o servidor.", "err");
        });
    });
  });
})();
</script>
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

/**
 * Rotas HTTP de diagnóstico e gerenciamento da sessão WhatsApp (/api/whatsapp/*).
 * Respeita WHATSAPP_QR_TOKEN nas mutações destrutivas/de conexão quando configurado.
 */
export const createWhatsAppSessionRouter = ({
  getStatus,
  resetSession,
  reconnect,
  accessToken = "",
}: WhatsAppSessionRouterOptions): Router => {
  const router = Router();

  const requireTokenIfConfigured = (
    req: Request,
    res: Response,
    next: () => void,
  ): void => {
    res.set("Cache-Control", "no-store");
    if (accessToken && !tokensMatch(extractRequestToken(req), accessToken)) {
      res.status(401).json({
        success: false,
        error:
          "Autenticação necessária. Informe o WHATSAPP_QR_TOKEN via Authorization: Bearer ou ?token=.",
      });
      return;
    }
    next();
  };

  router.get("/api/whatsapp/status", (_req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    res.json(getStatus());
  });

  router.post(
    "/api/whatsapp/reset-session",
    requireTokenIfConfigured,
    async (_req: Request, res: Response) => {
      try {
        const result = await resetSession();
        res.json({
          success: true,
          removedEntries: result.removedEntries,
          message:
            "Sessão antiga removida com segurança. Novo QR Code em geração.",
          status: result.status,
        });
      } catch (err: unknown) {
        if (isBusyError(err)) {
          res.status(409).json({
            success: false,
            error:
              err instanceof Error
                ? err.message
                : "Já existe uma operação de sessão em andamento.",
            status: getStatus(),
          });
          return;
        }
        res.status(500).json({
          success: false,
          error:
            err instanceof Error
              ? err.message
              : "Erro ao resetar sessão do WhatsApp.",
          status: getStatus(),
        });
      }
    },
  );

  router.post(
    "/api/whatsapp/reconnect",
    requireTokenIfConfigured,
    async (_req: Request, res: Response) => {
      try {
        const result = await reconnect();
        res.json({
          success: true,
          alreadyConnected: result.alreadyConnected,
          message: result.alreadyConnected
            ? "WhatsApp já está conectado."
            : "Reconexão iniciada preservando a sessão atual.",
          status: result.status,
        });
      } catch (err: unknown) {
        if (isBusyError(err)) {
          res.status(409).json({
            success: false,
            error:
              err instanceof Error
                ? err.message
                : "Já existe uma operação de sessão em andamento.",
            status: getStatus(),
          });
          return;
        }
        res.status(500).json({
          success: false,
          error:
            err instanceof Error
              ? err.message
              : "Erro ao reconectar WhatsApp.",
          status: getStatus(),
        });
      }
    },
  );

  return router;
};
