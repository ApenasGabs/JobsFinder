import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  RefreshCw,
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

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal-content"
        onClick={(e) => e.stopPropagation()}
        style={{
          maxWidth: '480px',
          width: '100%',
          textAlign: 'center',
          padding: '1.25rem',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: '0.9rem',
            gap: '0.5rem',
          }}
        >
          <h2 style={{ fontSize: '1.15rem', fontWeight: 600 }}>
            📲 Conectar WhatsApp
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fechar modal do WhatsApp"
            style={{
              background: 'none',
              border: 'none',
              color: '#94a3b8',
              cursor: 'pointer',
              padding: '0.25rem',
            }}
          >
            <X size={20} />
          </button>
        </div>

        {/* Badges de diagnóstico e contador de tentativas falhas */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'center',
            gap: '0.45rem',
            marginBottom: '0.9rem',
          }}
        >
          <span
            style={{
              fontSize: '0.76rem',
              fontWeight: 600,
              padding: '0.25rem 0.65rem',
              borderRadius: '999px',
              background:
                waStatus.status === 'connected'
                  ? 'rgba(16, 185, 129, 0.15)'
                  : waStatus.loggedOut
                    ? 'rgba(239, 68, 68, 0.15)'
                    : 'rgba(59, 130, 246, 0.15)',
              color:
                waStatus.status === 'connected'
                  ? '#34d399'
                  : waStatus.loggedOut
                    ? '#f87171'
                    : '#60a5fa',
              border:
                waStatus.status === 'connected'
                  ? '1px solid rgba(16, 185, 129, 0.35)'
                  : waStatus.loggedOut
                    ? '1px solid rgba(239, 68, 68, 0.35)'
                    : '1px solid rgba(59, 130, 246, 0.35)',
            }}
          >
            Status: {waStatusLabel}
          </span>
          <span
            data-testid="wa-failed-attempts-badge"
            style={{
              fontSize: '0.76rem',
              fontWeight: 600,
              padding: '0.25rem 0.65rem',
              borderRadius: '999px',
              background:
                waFailedAttempts > 0
                  ? 'rgba(245, 158, 11, 0.15)'
                  : 'rgba(148, 163, 184, 0.12)',
              color: waFailedAttempts > 0 ? '#fbbf24' : '#cbd5e1',
              border:
                waFailedAttempts > 0
                  ? '1px solid rgba(245, 158, 11, 0.35)'
                  : '1px solid #334155',
            }}
          >
            Tentativas falhas de reconexão: {waFailedAttempts}
          </span>
        </div>

        {/* Diagnóstico do último erro / logout */}
        {waHasDisconnectError && (
          <div
            role="alert"
            style={{
              textAlign: 'left',
              background: 'rgba(239, 68, 68, 0.1)',
              border: '1px solid rgba(239, 68, 68, 0.35)',
              borderRadius: '10px',
              padding: '0.75rem 0.9rem',
              marginBottom: '1rem',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.45rem',
                color: '#fca5a5',
                fontWeight: 600,
                fontSize: '0.84rem',
                marginBottom: '0.25rem',
              }}
            >
              <AlertTriangle size={15} />
              <span>
                {waStatus.lastDisconnectCode !== null &&
                waStatus.lastDisconnectCode !== undefined
                  ? `Último erro: código ${waStatus.lastDisconnectCode}`
                  : 'Sessão interrompida'}
              </span>
            </div>
            <p style={{ fontSize: '0.8rem', color: '#fecaca', lineHeight: 1.45 }}>
              {waStatus.lastDisconnectReason ||
                (waStatus.loggedOut
                  ? 'Sessão desconectada/logout (401). Apague a sessão antiga para gerar um novo QR Code.'
                  : 'Falha ao restabelecer a conexão com o WhatsApp Web.')}
            </p>
          </div>
        )}

        {/* Campo opcional de token se o servidor exigir WHATSAPP_QR_TOKEN */}
        {needsWaToken && (
          <div style={{ textAlign: 'left', marginBottom: '0.85rem' }}>
            <label
              htmlFor="wa-qr-token-input"
              style={{
                display: 'block',
                fontSize: '0.78rem',
                color: '#cbd5e1',
                marginBottom: '0.3rem',
              }}
            >
              Token de segurança (WHATSAPP_QR_TOKEN):
            </label>
            <input
              id="wa-qr-token-input"
              type="password"
              value={waActionToken}
              onChange={(e) => onTokenChange(e.target.value)}
              placeholder="Informe o WHATSAPP_QR_TOKEN configurado"
              style={{
                width: '100%',
                padding: '0.5rem 0.7rem',
                borderRadius: '8px',
                background: '#0f172a',
                border: '1px solid #475569',
                color: '#f8fafc',
                fontSize: '0.84rem',
              }}
            />
          </div>
        )}

        {/* Feedback de ação */}
        {waActionFeedback && (
          <div
            role="status"
            style={{
              fontSize: '0.82rem',
              padding: '0.6rem 0.8rem',
              borderRadius: '8px',
              marginBottom: '0.9rem',
              textAlign: 'left',
              background:
                waActionFeedback.type === 'success'
                  ? 'rgba(16, 185, 129, 0.14)'
                  : waActionFeedback.type === 'error'
                    ? 'rgba(239, 68, 68, 0.14)'
                    : 'rgba(59, 130, 246, 0.14)',
              border:
                waActionFeedback.type === 'success'
                  ? '1px solid rgba(16, 185, 129, 0.35)'
                  : waActionFeedback.type === 'error'
                    ? '1px solid rgba(239, 68, 68, 0.35)'
                    : '1px solid rgba(59, 130, 246, 0.35)',
              color:
                waActionFeedback.type === 'success'
                  ? '#6ee7b7'
                  : waActionFeedback.type === 'error'
                    ? '#fca5a5'
                    : '#93c5fd',
            }}
          >
            {waActionFeedback.message}
          </div>
        )}

        {waStatus.status === 'connected' ? (
          <div style={{ padding: '1rem 0.5rem 0.25rem' }}>
            <CheckCircle2
              size={46}
              color="#10b981"
              style={{ margin: '0 auto 0.85rem' }}
            />
            <h3 style={{ color: '#34d399', marginBottom: '0.45rem' }}>
              WhatsApp Conectado!
            </h3>
            <p style={{ fontSize: '0.9rem', color: '#94a3b8' }}>
              O bot está ativo no número <strong>+{waStatus.botNumber}</strong>.
            </p>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '0.6rem',
                marginTop: '1.25rem',
              }}
            >
              <button
                type="button"
                className="btn-action primary"
                onClick={onClose}
                style={{ width: '100%', justifyContent: 'center' }}
              >
                Concluir
              </button>
              <button
                type="button"
                className="btn-action danger"
                disabled={waSessionBusy}
                onClick={() => onResetSession(true)}
                style={{
                  width: '100%',
                  justifyContent: 'center',
                  opacity: waSessionBusy ? 0.6 : 1,
                  cursor: waSessionBusy ? 'not-allowed' : 'pointer',
                }}
              >
                <Trash2 size={15} />
                {isResettingWaSession || waStatus.isResetting
                  ? 'Desconectando e gerando novo QR...'
                  : 'Desconectar / Trocar número'}
              </button>
            </div>
          </div>
        ) : isResettingWaSession || waStatus.isResetting ? (
          <div style={{ padding: '1.5rem 0.5rem' }}>
            <RefreshCw
              size={32}
              className="animate-spin"
              color="#3b82f6"
              style={{ margin: '0 auto 0.9rem' }}
            />
            <p style={{ fontSize: '0.9rem', color: '#cbd5e1', fontWeight: 500 }}>
              Limpando sessão antiga e gerando novo QR Code...
            </p>
            <p
              style={{
                fontSize: '0.78rem',
                color: '#94a3b8',
                marginTop: '0.35rem',
              }}
            >
              Aguarde alguns segundos. O QR aparecerá automaticamente nesta
              janela.
            </p>
          </div>
        ) : waStatus.qrCode ? (
          <div>
            <p
              style={{
                fontSize: '0.84rem',
                color: '#94a3b8',
                marginBottom: '0.9rem',
              }}
            >
              Abra o WhatsApp no celular &gt;{' '}
              <strong>Aparelhos conectados</strong> &gt;{' '}
              <strong>Conectar aparelho</strong> e aponte a câmera:
            </p>
            <div
              style={{
                background: 'white',
                padding: '0.85rem',
                borderRadius: '12px',
                display: 'inline-block',
                marginBottom: '0.85rem',
                maxWidth: '100%',
              }}
            >
              <img
                src={waStatus.qrCode}
                alt="WhatsApp QR Code"
                style={{
                  width: '100%',
                  maxWidth: '240px',
                  height: 'auto',
                  display: 'block',
                }}
              />
            </div>
            <p
              style={{
                fontSize: '0.78rem',
                color: '#64748b',
                marginBottom: '1rem',
              }}
            >
              O código expira em ~20–40 segundos e atualiza automaticamente.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
              <button
                type="button"
                className="btn-action"
                disabled={waSessionBusy}
                onClick={() => onResetSession(false)}
                style={{
                  width: '100%',
                  justifyContent: 'center',
                  background: 'rgba(239, 68, 68, 0.14)',
                  borderColor: 'rgba(239, 68, 68, 0.45)',
                  color: '#fca5a5',
                  opacity: waSessionBusy ? 0.6 : 1,
                  cursor: waSessionBusy ? 'not-allowed' : 'pointer',
                }}
              >
                <Trash2 size={15} />
                Apagar sessão antiga e gerar novo QR
              </button>
              <button
                type="button"
                className="btn-action"
                disabled={waSessionBusy}
                onClick={onReconnect}
                style={{
                  width: '100%',
                  justifyContent: 'center',
                  opacity: waSessionBusy ? 0.6 : 1,
                  cursor: waSessionBusy ? 'not-allowed' : 'pointer',
                }}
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
          <div style={{ padding: '0.5rem 0.25rem' }}>
            <AlertCircle
              size={40}
              color={waStatus.loggedOut ? '#ef4444' : '#f59e0b'}
              style={{ margin: '0 auto 0.75rem' }}
            />
            <h3
              style={{
                color: waStatus.loggedOut ? '#fca5a5' : '#fde68a',
                fontSize: '1rem',
                marginBottom: '0.45rem',
              }}
            >
              {waStatus.loggedOut
                ? 'Sessão encerrada por logout (401)'
                : waStatus.lastDisconnectCode === 405
                  ? 'Falha de conexão com WhatsApp Web (405)'
                  : 'Não foi possível reconectar automaticamente'}
            </h3>
            <p
              style={{
                fontSize: '0.84rem',
                color: '#94a3b8',
                marginBottom: '1.1rem',
                lineHeight: 1.45,
              }}
            >
              {waStatus.loggedOut
                ? 'As credenciais salvas em auth_baileys expiraram. Apague a sessão antiga abaixo para gerar um novo QR Code sem precisar de terminal.'
                : 'Você pode tentar reconectar mantendo a sessão atual ou apagar a sessão antiga para iniciar um novo pareamento limpo.'}
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
              <button
                type="button"
                className="btn-action"
                disabled={waSessionBusy}
                onClick={() => onResetSession(false)}
                style={{
                  width: '100%',
                  justifyContent: 'center',
                  background: '#dc2626',
                  borderColor: '#ef4444',
                  color: 'white',
                  opacity: waSessionBusy ? 0.6 : 1,
                  cursor: waSessionBusy ? 'not-allowed' : 'pointer',
                }}
              >
                <Trash2 size={15} />
                Apagar sessão antiga e gerar novo QR
              </button>
              <button
                type="button"
                className="btn-action"
                disabled={waSessionBusy}
                onClick={onReconnect}
                style={{
                  width: '100%',
                  justifyContent: 'center',
                  opacity: waSessionBusy ? 0.6 : 1,
                  cursor: waSessionBusy ? 'not-allowed' : 'pointer',
                }}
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
          <div style={{ padding: '1.25rem 0.5rem 0.25rem' }}>
            <RefreshCw
              size={32}
              className="animate-spin"
              color="#3b82f6"
              style={{ margin: '0 auto 0.9rem' }}
            />
            <p
              style={{
                fontSize: '0.9rem',
                color: '#94a3b8',
                marginBottom: '1.1rem',
              }}
            >
              Gerando QR Code de conexão... aguarde um instante.
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.55rem' }}>
              <button
                type="button"
                className="btn-action"
                disabled={waSessionBusy}
                onClick={onReconnect}
                style={{
                  width: '100%',
                  justifyContent: 'center',
                  opacity: waSessionBusy ? 0.6 : 1,
                  cursor: waSessionBusy ? 'not-allowed' : 'pointer',
                }}
              >
                <RefreshCw
                  size={15}
                  className={isReconnectingWa ? 'animate-spin' : ''}
                />
                {isReconnectingWa ? 'Reconectando...' : 'Tentar reconectar'}
              </button>
              <button
                type="button"
                className="btn-action"
                disabled={waSessionBusy}
                onClick={() => onResetSession(false)}
                style={{
                  width: '100%',
                  justifyContent: 'center',
                  background: 'rgba(239, 68, 68, 0.14)',
                  borderColor: 'rgba(239, 68, 68, 0.45)',
                  color: '#fca5a5',
                  opacity: waSessionBusy ? 0.6 : 1,
                  cursor: waSessionBusy ? 'not-allowed' : 'pointer',
                }}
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
