import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
  Smartphone,
  Trash2,
  X,
} from 'lucide-react';

export interface WhatsAppModalStatus {
  status: 'disconnected' | 'connecting' | 'connected';
  botNumber: string | null;
  qrCode: string | null;
  failedReconnectAttempts?: number;
  reconnectAttempts?: number;
  lastDisconnectCode?: number | null;
  lastDisconnectReason?: string | null;
  loggedOut?: boolean;
  isResetting?: boolean;
}

export interface WhatsAppActionFeedback {
  type: 'success' | 'error' | 'info';
  message: string;
}

interface WhatsAppSessionModalProps {
  waStatus: WhatsAppModalStatus;
  isResettingWaSession: boolean;
  isReconnectingWa: boolean;
  waActionFeedback: WhatsAppActionFeedback | null;
  needsWaToken: boolean;
  waActionToken: string;
  onTokenChange: (token: string) => void;
  onClose: () => void;
  onResetSession: (isSwapNumber: boolean) => void;
  onReconnect: () => void;
}

export function WhatsAppSessionModal({
  waStatus,
  isResettingWaSession,
  isReconnectingWa,
  waActionFeedback,
  needsWaToken,
  waActionToken,
  onTokenChange,
  onClose,
  onResetSession,
  onReconnect,
}: WhatsAppSessionModalProps) {
  const waFailedAttempts = Math.max(
    0,
    waStatus.failedReconnectAttempts ?? waStatus.reconnectAttempts ?? 0,
  );
  const waSessionBusy =
    isResettingWaSession || isReconnectingWa || Boolean(waStatus.isResetting);
  const waHasDisconnectError =
    waStatus.status !== 'connected' &&
    (Boolean(waStatus.loggedOut) ||
      waFailedAttempts > 0 ||
      (waStatus.lastDisconnectCode !== null &&
        waStatus.lastDisconnectCode !== undefined) ||
      Boolean(waStatus.lastDisconnectReason));
  const waStatusLabel =
    waStatus.isResetting || isResettingWaSession
      ? 'Resetando sessão'
      : waStatus.status === 'connected'
        ? 'Conectado'
        : waStatus.status === 'connecting'
          ? 'Conectando'
          : 'Desconectado';
  const statusBadgeClass =
    waStatus.status === 'connected'
      ? 'wa-badge wa-badge--connected'
      : waStatus.loggedOut
        ? 'wa-badge wa-badge--error'
        : 'wa-badge wa-badge--info';
  const attemptsBadgeClass =
    waFailedAttempts > 0
      ? 'wa-badge wa-badge--warn'
      : 'wa-badge wa-badge--neutral';
  const feedbackClass =
    waActionFeedback?.type === 'success'
      ? 'wa-feedback wa-feedback--success'
      : waActionFeedback?.type === 'error'
        ? 'wa-feedback wa-feedback--error'
        : 'wa-feedback wa-feedback--info';

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content wa-modal-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="wa-modal-header">
          <h2 className="wa-modal-title">
            <Smartphone size={18} aria-hidden="true" />
            <span>Conectar WhatsApp</span>
          </h2>
          <button
            type="button"
            className="wa-modal-close"
            onClick={onClose}
            aria-label="Fechar modal do WhatsApp"
          >
            <X size={20} />
          </button>
        </div>

        {/* Badges de diagnóstico e contador de tentativas falhas */}
        <div className="wa-modal-badges">
          <span className={statusBadgeClass}>Status: {waStatusLabel}</span>
          <span
            data-testid="wa-failed-attempts-badge"
            className={attemptsBadgeClass}
          >
            Tentativas falhas de reconexão: {waFailedAttempts}
          </span>
        </div>

        {/* Diagnóstico do último erro / logout */}
        {waHasDisconnectError && (
          <div role="alert" className="wa-alert-box">
            <div className="wa-alert-heading">
              <AlertTriangle size={15} />
              <span>
                {waStatus.lastDisconnectCode !== null &&
                waStatus.lastDisconnectCode !== undefined
                  ? `Último erro: código ${waStatus.lastDisconnectCode}`
                  : 'Sessão interrompida'}
              </span>
            </div>
            <p className="wa-alert-body">
              {waStatus.lastDisconnectReason ||
                (waStatus.loggedOut
                  ? 'Sessão desconectada/logout (401). Apague a sessão antiga para gerar um novo QR Code.'
                  : 'Falha ao restabelecer a conexão com o WhatsApp Web.')}
            </p>
          </div>
        )}

        {/* Campo opcional de token se o servidor exigir WHATSAPP_QR_TOKEN */}
        {needsWaToken && (
          <div className="wa-token-field">
            <label htmlFor="wa-qr-token-input" className="wa-token-label">
              Token de segurança (WHATSAPP_QR_TOKEN):
            </label>
            <input
              id="wa-qr-token-input"
              type="password"
              className="wa-token-input"
              value={waActionToken}
              onChange={(e) => onTokenChange(e.target.value)}
              placeholder="Informe o WHATSAPP_QR_TOKEN configurado"
            />
          </div>
        )}

        {/* Feedback de ação */}
        {waActionFeedback && (
          <div role="status" className={feedbackClass}>
            {waActionFeedback.message}
          </div>
        )}

        {waStatus.status === 'connected' ? (
          <div className="wa-section-connected">
            <CheckCircle2
              size={46}
              className="wa-icon--success wa-icon-centered"
            />
            <h3 className="wa-heading-success">WhatsApp Conectado!</h3>
            <p className="wa-text-muted">
              O bot está ativo no número <strong>+{waStatus.botNumber}</strong>.
            </p>
            <div className="wa-actions-stack">
              <button
                type="button"
                className="btn-action primary wa-btn-full"
                onClick={onClose}
              >
                Concluir
              </button>
              <button
                type="button"
                className="btn-action danger wa-btn-full"
                disabled={waSessionBusy}
                onClick={() => onResetSession(true)}
              >
                <Trash2 size={15} />
                {isResettingWaSession || waStatus.isResetting
                  ? 'Desconectando e gerando novo QR...'
                  : 'Desconectar / Trocar número'}
              </button>
            </div>
          </div>
        ) : isResettingWaSession || waStatus.isResetting ? (
          <div className="wa-section-loading">
            <RefreshCw
              size={32}
              className="animate-spin wa-icon--info wa-icon-centered"
            />
            <p className="wa-text-primary">
              Limpando sessão antiga e gerando novo QR Code...
            </p>
            <p className="wa-text-hint">
              Aguarde alguns segundos. O QR aparecerá automaticamente nesta
              janela.
            </p>
          </div>
        ) : waStatus.qrCode ? (
          <div>
            <p className="wa-text-muted">
              Abra o WhatsApp no celular &gt;{' '}
              <strong>Aparelhos conectados</strong> &gt;{' '}
              <strong>Conectar aparelho</strong> e aponte a câmera:
            </p>
            <div className="wa-qr-frame">
              <img
                src={waStatus.qrCode}
                alt="WhatsApp QR Code"
                className="wa-qr-image"
              />
            </div>
            <p className="wa-text-subtle">
              O código expira em ~20–40 segundos e atualiza automaticamente.
            </p>
            <div className="wa-actions-stack">
              <button
                type="button"
                className="btn-action wa-btn-full wa-btn-danger-soft"
                disabled={waSessionBusy}
                onClick={() => onResetSession(false)}
              >
                <Trash2 size={15} />
                Apagar sessão antiga e gerar novo QR
              </button>
              <button
                type="button"
                className="btn-action wa-btn-full"
                disabled={waSessionBusy}
                onClick={onReconnect}
              >
                <RefreshCw
                  size={15}
                  className={isReconnectingWa ? 'animate-spin' : ''}
                />
                {isReconnectingWa ? 'Reconectando...' : 'Tentar reconectar'}
              </button>
            </div>
          </div>
        ) : waHasDisconnectError ? (
          <div className="wa-section-error">
            <AlertCircle
              size={40}
              className={`${waStatus.loggedOut ? 'wa-icon--danger' : 'wa-icon--warn'} wa-icon-centered`}
            />
            <h3
              className={
                waStatus.loggedOut ? 'wa-heading-error' : 'wa-heading-warn'
              }
            >
              {waStatus.loggedOut
                ? 'Sessão encerrada por logout (401)'
                : waStatus.lastDisconnectCode === 405
                  ? 'Falha de conexão com WhatsApp Web (405)'
                  : 'Não foi possível reconectar automaticamente'}
            </h3>
            <p className="wa-text-muted">
              {waStatus.loggedOut
                ? 'As credenciais salvas em auth_baileys expiraram. Apague a sessão antiga abaixo para gerar um novo QR Code sem precisar de terminal.'
                : 'Você pode tentar reconectar mantendo a sessão atual ou apagar a sessão antiga para iniciar um novo pareamento limpo.'}
            </p>
            <div className="wa-actions-stack">
              <button
                type="button"
                className="btn-action wa-btn-full wa-btn-danger-solid"
                disabled={waSessionBusy}
                onClick={() => onResetSession(false)}
              >
                <Trash2 size={15} />
                Apagar sessão antiga e gerar novo QR
              </button>
              <button
                type="button"
                className="btn-action wa-btn-full"
                disabled={waSessionBusy}
                onClick={onReconnect}
              >
                <RefreshCw
                  size={15}
                  className={isReconnectingWa ? 'animate-spin' : ''}
                />
                {isReconnectingWa ? 'Reconectando...' : 'Tentar reconectar'}
              </button>
            </div>
          </div>
        ) : (
          <div className="wa-section-waiting">
            <RefreshCw
              size={32}
              className="animate-spin wa-icon--info wa-icon-centered"
            />
            <p className="wa-text-muted">
              Gerando QR Code de conexão... aguarde um instante.
            </p>
            <div className="wa-actions-stack">
              <button
                type="button"
                className="btn-action wa-btn-full"
                disabled={waSessionBusy}
                onClick={onReconnect}
              >
                <RefreshCw
                  size={15}
                  className={isReconnectingWa ? 'animate-spin' : ''}
                />
                {isReconnectingWa ? 'Reconectando...' : 'Tentar reconectar'}
              </button>
              <button
                type="button"
                className="btn-action wa-btn-full wa-btn-danger-soft"
                disabled={waSessionBusy}
                onClick={() => onResetSession(false)}
              >
                <Trash2 size={15} />
                Apagar sessão antiga e gerar novo QR
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
