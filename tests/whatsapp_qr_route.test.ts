import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import express from "express";
import qrcode from "qrcode";
import {
  buildQrPage,
  createWhatsAppQrRouter,
  decodePngDataUrl,
  QrStatusSnapshot,
  tokensMatch,
} from "../server/routes/whatsapp-qr.js";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const startApp = async (
  getStatus: () => QrStatusSnapshot,
  accessToken?: string,
): Promise<{ baseUrl: string; close: () => Promise<void> }> => {
  const app = express();
  app.use(createWhatsAppQrRouter({ getStatus, accessToken }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe("WhatsApp QR route helpers", () => {
  it("decodePngDataUrl aceita apenas DataURL PNG valido", async () => {
    const dataUrl = await qrcode.toDataURL("2@abc,def");
    const png = decodePngDataUrl(dataUrl);
    assert.ok(png);
    assert.deepEqual(png.subarray(0, 8), PNG_SIGNATURE);

    assert.equal(decodePngDataUrl(null), null);
    assert.equal(decodePngDataUrl("data:text/plain;base64,aGk="), null);
    assert.equal(decodePngDataUrl("data:image/png;base64,"), null);
  });

  it("tokensMatch compara segredos e rejeita vazios", () => {
    assert.equal(tokensMatch("abc", "abc"), true);
    assert.equal(tokensMatch("abd", "abc"), false);
    assert.equal(tokensMatch("", "abc"), false);
    assert.equal(tokensMatch("abc", ""), false);
  });

  it("buildQrPage cobre conectado, aguardando e QR com token escapado", () => {
    assert.match(buildQrPage({ status: "connected", qrCode: null }, ""), /WhatsApp conectado/);
    assert.match(buildQrPage({ status: "connecting", qrCode: null }, ""), /Aguardando QR Code/);

    const page = buildQrPage({ status: "connecting", qrCode: "data:image/png;base64,AA==" }, 'a"b<c');
    assert.match(page, /<img src="\/qr\.png\?token=a%22b%3Cc&amp;v=\d+"/);
    assert.match(page, /http-equiv="refresh"/);
  });
});

describe("GET /qr e /qr.png", () => {
  let snapshot: QrStatusSnapshot = { status: "connecting", qrCode: null };
  let app: { baseUrl: string; close: () => Promise<void> };

  before(async () => {
    app = await startApp(() => snapshot, "qr_secret");
  });

  after(async () => {
    await app.close();
  });

  it("exige token quando configurado", async () => {
    assert.equal((await fetch(`${app.baseUrl}/qr`)).status, 401);
    assert.equal((await fetch(`${app.baseUrl}/qr.png?token=errado`)).status, 401);
  });

  it("retorna 404 no PNG quando nao ha QR pendente", async () => {
    snapshot = { status: "connecting", qrCode: null };
    const res = await fetch(`${app.baseUrl}/qr.png?token=qr_secret`);
    assert.equal(res.status, 404);
  });

  it("serve pagina HTML e PNG valido quando ha QR", async () => {
    snapshot = { status: "connecting", qrCode: await qrcode.toDataURL("2@abc,def,ghi") };

    const page = await fetch(`${app.baseUrl}/qr?token=qr_secret`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.match(await page.text(), /\/qr\.png\?token=qr_secret/);

    const png = await fetch(`${app.baseUrl}/qr.png`, {
      headers: { Authorization: "Bearer qr_secret" },
    });
    assert.equal(png.status, 200);
    assert.equal(png.headers.get("content-type"), "image/png");
    const bytes = Buffer.from(await png.arrayBuffer());
    assert.deepEqual(bytes.subarray(0, 8), PNG_SIGNATURE);
  });

  it("fica aberto quando nenhum token e configurado", async () => {
    const openApp = await startApp(() => ({ status: "connected", qrCode: null }));
    try {
      const res = await fetch(`${openApp.baseUrl}/qr`);
      assert.equal(res.status, 200);
      assert.match(await res.text(), /WhatsApp conectado/);
    } finally {
      await openApp.close();
    }
  });
});
