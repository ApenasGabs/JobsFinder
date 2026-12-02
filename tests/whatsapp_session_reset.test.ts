import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DisconnectReason, WASocket } from "@whiskeysockets/baileys";
import express from "express";
import {
  clearAuthDirectorySafely,
  WhatsAppBot,
  WhatsAppSessionBusyError,
} from "../server/bot/whatsapp.js";
import {
  createWhatsAppQrRouter,
  createWhatsAppSessionRouter,
} from "../server/routes/whatsapp-qr.js";

interface FakeSocket {
  ev: EventEmitter;
  user?: { id: string };
  endCalls: number;
  wsCloseCalls: number;
  listenersRemoved: boolean;
  socket: WASocket;
  /** Emite evento mesmo que removeAllListeners tenha sido chamado (para simular evento atrasado/em voo). */
  retainedHandlers: Map<string, Array<(...args: unknown[]) => unknown>>;
}

function createFakeSocket(userId?: string): FakeSocket {
  const emitter = new EventEmitter();
  const retainedHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const originalOn = emitter.on.bind(emitter);
  emitter.on = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
    const key = String(event);
    const list = retainedHandlers.get(key) || [];
    list.push(listener);
    retainedHandlers.set(key, list);
    return originalOn(event, listener);
  }) as typeof emitter.on;

  const fake: FakeSocket = {
    ev: emitter,
    user: userId ? { id: userId } : undefined,
    endCalls: 0,
    wsCloseCalls: 0,
    listenersRemoved: false,
    retainedHandlers,
    socket: null as unknown as WASocket,
  };

  const originalRemoveAll = emitter.removeAllListeners.bind(emitter);
  emitter.removeAllListeners = ((event?: string | symbol) => {
    fake.listenersRemoved = true;
    return event !== undefined ? originalRemoveAll(event) : originalRemoveAll();
  }) as typeof emitter.removeAllListeners;

  fake.socket = {
    ev: emitter,
    get user() {
      return fake.user;
    },
    end: () => {
      fake.endCalls += 1;
    },
    ws: {
      close: () => {
        fake.wsCloseCalls += 1;
      },
    },
  } as unknown as WASocket;

  return fake;
}

describe("WhatsAppBot — Session Reset, Reconnect Counter & Generation Lock (Issue #50)", () => {
  let tempAuthDir: string;
  let createdSockets: FakeSocket[];
  let scheduledTimers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
  let saveCredsCalls: number[];
  let capturedVersions: Array<unknown>;

  beforeEach(() => {
    tempAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), "jobsfinder-auth-test-"));
    createdSockets = [];
    scheduledTimers = [];
    saveCredsCalls = [];
    capturedVersions = [];

    WhatsAppBot.resetRuntimeStateForTesting();
    WhatsAppBot.setRuntimeDepsForTesting({
      getAuthDir: () => tempAuthDir,
      useAuthState: async () => {
        const idx = saveCredsCalls.length;
        saveCredsCalls.push(0);
        return {
          state: { creds: {} as never, keys: {} as never },
          saveCreds: async () => {
            saveCredsCalls[idx] += 1;
          },
        };
      },
      fetchVersion: async () => ({
        version: [2, 3000, 1020304050] as [number, number, number],
        isLatest: true,
      }),
      qrToDataURL: async (qr: string) =>
        `data:image/png;base64,${Buffer.from(qr).toString("base64")}`,
      makeSocket: (config) => {
        capturedVersions.push(config.version);
        const fake = createFakeSocket(`551199999000${createdSockets.length + 1}:1@s.whatsapp.net`);
        createdSockets.push(fake);
        return fake.socket;
      },
      setTimer: (fn: () => void, ms: number) => {
        const entry = { fn, ms, cleared: false };
        scheduledTimers.push(entry);
        return entry as unknown as NodeJS.Timeout;
      },
      clearTimer: (timer: NodeJS.Timeout) => {
        const entry = timer as unknown as { cleared: boolean };
        if (entry) entry.cleared = true;
      },
    });
  });

  afterEach(() => {
    WhatsAppBot.resetRuntimeStateForTesting();
    if (fs.existsSync(tempAuthDir)) {
      fs.rmSync(tempAuthDir, { recursive: true, force: true });
    }
  });

  it("incrementa tentativas falhas de reconexão a cada falha e reseta para 0 ao conectar (open)", async () => {
    await WhatsAppBot.initialize();
    assert.equal(createdSockets.length, 1);
    assert.deepEqual(capturedVersions[0], [2, 3000, 1020304050]);

    // Falha 1: erro 405
    createdSockets[0].ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 405 } } },
    });

    let status = WhatsAppBot.getStatus();
    assert.equal(status.status, "disconnected");
    assert.equal(status.failedReconnectAttempts, 1);
    assert.equal(status.reconnectAttempts, 1);
    assert.equal(status.lastDisconnectCode, 405);
    assert.match(status.lastDisconnectReason ?? "", /405/);
    assert.equal(status.loggedOut, false);
    assert.equal(scheduledTimers.length, 1);

    // Simula disparo do timer agendado -> nova tentativa -> falha 2 (503)
    scheduledTimers[0].fn();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(createdSockets.length, 2);

    createdSockets[1].ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.unavailableService } } },
    });

    status = WhatsAppBot.getStatus();
    assert.equal(status.failedReconnectAttempts, 2);
    assert.equal(status.reconnectAttempts, 2);
    assert.equal(status.lastDisconnectCode, 503);
    assert.equal(scheduledTimers.length, 2);

    // Terceira tentativa conecta com sucesso -> contador volta a 0 e limpa erro
    scheduledTimers[1].fn();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(createdSockets.length, 3);

    createdSockets[2].ev.emit("connection.update", { connection: "open" });

    status = WhatsAppBot.getStatus();
    assert.equal(status.status, "connected");
    assert.equal(status.failedReconnectAttempts, 0);
    assert.equal(status.reconnectAttempts, 0);
    assert.equal(status.lastDisconnectCode, null);
    assert.equal(status.lastDisconnectReason, null);
    assert.equal(status.loggedOut, false);
    assert.equal(status.botNumber, "5511999990003");
  });

  it("marca loggedOut=true no erro 401 e não agenda reconexão automática", async () => {
    await WhatsAppBot.initialize();
    createdSockets[0].ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
    });

    const status = WhatsAppBot.getStatus();
    assert.equal(status.status, "disconnected");
    assert.equal(status.loggedOut, true);
    assert.equal(status.lastDisconnectCode, 401);
    assert.match(status.lastDisconnectReason ?? "", /401/);
    assert.equal(scheduledTimers.length, 0);
  });

  it("protege contra race condition: eventos e timers atrasados da geração N são ignorados após resetSession() (geração N+1)", async () => {
    await WhatsAppBot.initialize();
    const gen1Socket = createdSockets[0];
    const epochBeforeReset = WhatsAppBot.getConnectionEpoch();

    // Geração 1 falha com 405 e agenda timer de reconexão
    gen1Socket.ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 405 } } },
    });
    assert.equal(WhatsAppBot.getStatus().failedReconnectAttempts, 1);
    assert.equal(scheduledTimers.length, 1);
    const staleTimer = scheduledTimers[0];

    // Popula credenciais antigas no diretório temporário
    fs.writeFileSync(path.join(tempAuthDir, "creds.json"), '{"old":true}');

    // Operador aciona resetSession() -> geração N+1
    await WhatsAppBot.resetSession();
    const epochAfterReset = WhatsAppBot.getConnectionEpoch();
    assert.ok(epochAfterReset > epochBeforeReset);
    assert.equal(staleTimer.cleared, true, "Timer da geração anterior deve ter sido cancelado");
    assert.equal(createdSockets.length, 2);

    const gen2Socket = createdSockets[1];
    // Geração 2 emite QR e conecta com sucesso
    gen2Socket.ev.emit("connection.update", { qr: "fresh-qr-gen2" });
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(WhatsAppBot.getStatus().qrCode?.startsWith("data:image/png;base64,"));

    gen2Socket.ev.emit("connection.update", { connection: "open" });
    assert.equal(WhatsAppBot.getStatus().status, "connected");
    assert.equal(WhatsAppBot.getStatus().botNumber, "5511999990002");
    assert.equal(WhatsAppBot.getStatus().failedReconnectAttempts, 0);

    // AGORA simula race condition extrema:
    // 1) Handler retido da geração 1 recebe 'close' com 401/405 atrasado
    const staleConnHandlers = gen1Socket.retainedHandlers.get("connection.update") || [];
    assert.ok(staleConnHandlers.length > 0);
    for (const handler of staleConnHandlers) {
      await handler({
        connection: "close",
        lastDisconnect: { error: { output: { statusCode: DisconnectReason.loggedOut } } },
      });
    }

    // 2) Handler retido de creds.update da geração 1 dispara atrasado
    const staleCredsHandlers = gen1Socket.retainedHandlers.get("creds.update") || [];
    for (const handler of staleCredsHandlers) {
      await handler();
    }
    assert.equal(saveCredsCalls[0], 0, "creds.update obsoleto da geração 1 não pode salvar credenciais antigas");

    // 3) Mesmo se o callback do timer antigo disparar atrasado, deve ser ignorado pelo epoch guard
    staleTimer.fn();
    await new Promise((r) => setTimeout(r, 15));

    // A nova sessão (geração 2) permanece 100% íntegra e conectada!
    const finalStatus = WhatsAppBot.getStatus();
    assert.equal(finalStatus.status, "connected");
    assert.equal(finalStatus.botNumber, "5511999990002");
    assert.equal(finalStatus.loggedOut, false);
    assert.equal(finalStatus.lastDisconnectCode, null);
    assert.equal(finalStatus.failedReconnectAttempts, 0);
    assert.equal(createdSockets.length, 2, "Timer obsoleto não pode criar um 3º socket");
  });

  it("resetSession() limpa com segurança arquivos/subpastas de AUTH_BAILEYS_DIR, encerra socket anterior e gera novo QR", async () => {
    await WhatsAppBot.initialize();
    const oldSocket = createdSockets[0];

    fs.writeFileSync(path.join(tempAuthDir, "creds.json"), '{"session":"old"}');
    fs.writeFileSync(path.join(tempAuthDir, "pre-key-1.json"), '{"key":1}');
    fs.mkdirSync(path.join(tempAuthDir, "nested"));
    fs.writeFileSync(path.join(tempAuthDir, "nested", "signal.json"), "{}");

    const result = await WhatsAppBot.resetSession();
    assert.equal(result.removedEntries, 3);
    assert.equal(fs.existsSync(tempAuthDir), true, "Diretório raiz deve continuar existindo (volume Docker)");
    assert.deepEqual(fs.readdirSync(tempAuthDir), []);
    assert.equal(oldSocket.listenersRemoved, true);
    assert.equal(oldSocket.endCalls, 1);
    assert.equal(createdSockets.length, 2);

    // Novo socket gera QR code
    createdSockets[1].ev.emit("connection.update", { qr: "novo-qr-pos-reset" });
    await new Promise((r) => setTimeout(r, 10));

    const status = WhatsAppBot.getStatus();
    assert.equal(status.status, "connecting");
    assert.ok(status.qrCode?.startsWith("data:image/png;base64,"));
    assert.equal(status.loggedOut, false);
    assert.equal(status.failedReconnectAttempts, 0);
  });

  it("clearAuthDirectorySafely bloqueia path traversal, symlinks e diretórios protegidos", () => {
    assert.throws(() => clearAuthDirectorySafely(""), /vazio/);
    assert.throws(() => clearAuthDirectorySafely("/"), /protegido/);
    assert.throws(() => clearAuthDirectorySafely(os.tmpdir()), /protegido/);
    assert.throws(() => clearAuthDirectorySafely("/tmp/foo/../bar"), /path traversal/i);

    const symlinkPath = path.join(os.tmpdir(), `jobsfinder-symlink-${Date.now()}`);
    try {
      fs.symlinkSync(tempAuthDir, symlinkPath);
      assert.throws(() => clearAuthDirectorySafely(symlinkPath), /link simbólico/i);
    } finally {
      if (fs.existsSync(symlinkPath)) fs.unlinkSync(symlinkPath);
    }
  });

  it("bloqueia chamadas concorrentes de resetSession() e reconnect() com WhatsAppSessionBusyError (409)", async () => {
    let releaseAuth!: () => void;
    const authBarrier = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });

    WhatsAppBot.setRuntimeDepsForTesting({
      getAuthDir: () => tempAuthDir,
      useAuthState: async () => {
        await authBarrier;
        return {
          state: { creds: {} as never, keys: {} as never },
          saveCreds: async () => {},
        };
      },
      fetchVersion: async () => ({
        version: [2, 3000, 1] as [number, number, number],
        isLatest: true,
      }),
      makeSocket: () => {
        const fake = createFakeSocket();
        createdSockets.push(fake);
        return fake.socket;
      },
    });

    const firstReset = WhatsAppBot.resetSession();
    assert.equal(WhatsAppBot.getStatus().isResetting, true);

    await assert.rejects(
      () => WhatsAppBot.resetSession(),
      (err: unknown) =>
        err instanceof WhatsAppSessionBusyError && err.statusCode === 409,
    );
    await assert.rejects(
      () => WhatsAppBot.reconnect(),
      (err: unknown) =>
        err instanceof WhatsAppSessionBusyError && err.statusCode === 409,
    );

    releaseAuth();
    const done = await firstReset;
    assert.equal(done.status.isResetting, false);
    assert.equal(done.status.status, "connecting");
  });

  it("reconnect() nunca desconecta uma sessão saudável já conectada e preserva auth_baileys quando desconectado", async () => {
    fs.writeFileSync(path.join(tempAuthDir, "creds.json"), '{"keep":true}');
    await WhatsAppBot.initialize();
    const sock1 = createdSockets[0];
    sock1.ev.emit("connection.update", { connection: "open" });

    const alreadyRes = await WhatsAppBot.reconnect();
    assert.equal(alreadyRes.alreadyConnected, true);
    assert.equal(sock1.endCalls, 0, "Sessão saudável não pode ser encerrada");
    assert.equal(createdSockets.length, 1);

    // Simula queda transitória (428) e reconexão manual -> preserva creds.json
    sock1.ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: DisconnectReason.connectionClosed } } },
    });
    assert.equal(WhatsAppBot.getStatus().failedReconnectAttempts, 1);

    const reconRes = await WhatsAppBot.reconnect();
    assert.equal(reconRes.alreadyConnected, false);
    assert.equal(createdSockets.length, 2);
    assert.equal(
      fs.existsSync(path.join(tempAuthDir, "creds.json")),
      true,
      "reconnect() não pode apagar credenciais salvas",
    );
  });

  it("faz fallback seguro quando fetchLatestBaileysVersion falha", async () => {
    WhatsAppBot.setRuntimeDepsForTesting({
      getAuthDir: () => tempAuthDir,
      useAuthState: async () => ({
        state: { creds: {} as never, keys: {} as never },
        saveCreds: async () => {},
      }),
      fetchVersion: async () => {
        throw new Error("network offline");
      },
      makeSocket: (config) => {
        capturedVersions.push(config.version);
        const fake = createFakeSocket();
        createdSockets.push(fake);
        return fake.socket;
      },
    });

    await WhatsAppBot.initialize();
    assert.equal(createdSockets.length, 1);
    assert.equal(capturedVersions[0], undefined);
    assert.equal(WhatsAppBot.getStatus().status, "connecting");
  });
});

describe("HTTP routes — /api/whatsapp/status, /reset-session, /reconnect e /qr", () => {
  const startServer = async (options: {
    accessToken?: string;
    busy?: boolean;
    alreadyConnected?: boolean;
  }) => {
    const app = express();
    app.use(express.json());

    let state = {
      status: "disconnected" as "disconnected" | "connecting" | "connected",
      botNumber: null as string | null,
      qrCode: null as string | null,
      failedReconnectAttempts: 3,
      reconnectAttempts: 3,
      lastDisconnectCode: 405 as number | null,
      lastDisconnectReason: 'Erro <script>alert("xss")</script> 405' as string | null,
      loggedOut: false,
      isResetting: false,
    };

    const resetSession = async () => {
      if (options.busy) throw new WhatsAppSessionBusyError();
      state = {
        ...state,
        status: "connecting",
        failedReconnectAttempts: 0,
        reconnectAttempts: 0,
        lastDisconnectCode: null,
        lastDisconnectReason: null,
        loggedOut: false,
        isResetting: false,
      };
      return { removedEntries: 4, status: state };
    };

    const reconnect = async () => {
      if (options.busy) throw new WhatsAppSessionBusyError();
      if (options.alreadyConnected) {
        state = {
          ...state,
          status: "connected",
          botNumber: "5511988887777",
          failedReconnectAttempts: 0,
          reconnectAttempts: 0,
          lastDisconnectCode: null,
          lastDisconnectReason: null,
          loggedOut: false,
        };
        return { alreadyConnected: true, status: state };
      }
      state = { ...state, status: "connecting" };
      return { alreadyConnected: false, status: state };
    };

    app.use(
      createWhatsAppSessionRouter({
        getStatus: () => state,
        resetSession,
        reconnect,
        accessToken: options.accessToken,
      }),
    );
    app.use(
      createWhatsAppQrRouter({
        getStatus: () => state,
        accessToken: options.accessToken,
      }),
    );

    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const { port } = server.address() as AddressInfo;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  };

  it("expõe diagnóstico completo no /api/whatsapp/status e escapa XSS + exibe botões no /qr", async () => {
    const srv = await startServer({});
    try {
      const statusRes = await fetch(`${srv.baseUrl}/api/whatsapp/status`);
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as Record<string, unknown>;
      assert.equal(statusJson.failedReconnectAttempts, 3);
      assert.equal(statusJson.reconnectAttempts, 3);
      assert.equal(statusJson.lastDisconnectCode, 405);
      assert.equal(statusJson.loggedOut, false);
      assert.equal(statusJson.isResetting, false);

      const qrRes = await fetch(`${srv.baseUrl}/qr`);
      assert.equal(qrRes.status, 200);
      const html = await qrRes.text();
      assert.match(html, /Tentativas falhas de reconexão: 3/);
      assert.match(html, /Código 405/);
      assert.match(html, /Apagar sessão antiga e gerar novo QR/);
      assert.match(html, /Tentar reconectar/);
      assert.doesNotMatch(html, /<script>alert\("xss"\)<\/script>/);
      assert.match(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
    } finally {
      await srv.close();
    }
  });

  it("permite reset-session e reconnect, exige token quando configurado e retorna 409 quando ocupado", async () => {
    const authSrv = await startServer({ accessToken: "top_secret" });
    try {
      // Sem token -> 401
      const unauthReset = await fetch(`${authSrv.baseUrl}/api/whatsapp/reset-session`, {
        method: "POST",
      });
      assert.equal(unauthReset.status, 401);

      const unauthRecon = await fetch(`${authSrv.baseUrl}/api/whatsapp/reconnect`, {
        method: "POST",
      });
      assert.equal(unauthRecon.status, 401);

      // Com Bearer token -> 200
      const okReset = await fetch(`${authSrv.baseUrl}/api/whatsapp/reset-session`, {
        method: "POST",
        headers: { Authorization: "Bearer top_secret" },
      });
      assert.equal(okReset.status, 200);
      const resetBody = (await okReset.json()) as {
        success: boolean;
        removedEntries: number;
        status: { failedReconnectAttempts: number; status: string };
      };
      assert.equal(resetBody.success, true);
      assert.equal(resetBody.removedEntries, 4);
      assert.equal(resetBody.status.failedReconnectAttempts, 0);
      assert.equal(resetBody.status.status, "connecting");

      const okRecon = await fetch(`${authSrv.baseUrl}/api/whatsapp/reconnect`, {
        method: "POST",
        headers: { Authorization: "Bearer top_secret" },
      });
      assert.equal(okRecon.status, 200);
    } finally {
      await authSrv.close();
    }

    const busySrv = await startServer({ busy: true });
    try {
      const busyReset = await fetch(`${busySrv.baseUrl}/api/whatsapp/reset-session`, {
        method: "POST",
      });
      assert.equal(busyReset.status, 409);

      const busyRecon = await fetch(`${busySrv.baseUrl}/api/whatsapp/reconnect`, {
        method: "POST",
      });
      assert.equal(busyRecon.status, 409);
    } finally {
      await busySrv.close();
    }
  });
});
