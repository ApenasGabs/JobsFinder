import assert from "node:assert/strict";
import http from "node:http";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  extractPageWithBrowserUse,
  getBrowserUseWorkerUrl,
  isBrowserUseFallbackEnabled,
  isPublicHttpUrl,
} from "../server/engines/browserUseFallback.js";
import { Freelas99Scraper } from "../server/scrapers/freelas99.js";
import { GeekHunterScraper } from "../server/scrapers/geekhunter.js";
import { ProgramathorScraper } from "../server/scrapers/programathor.js";
import { ScraperHealthService } from "../server/services/scraper-health.js";
import { StorageService } from "../server/services/storage.js";
import { Job } from "../server/types.js";

const GEEKHUNTER_VALID_HTML = `
  <html><body>
    <div class="css-wrapper">
      <div class="css-card">
        <a href="/pt/acme-tech-12/jobs/desenvolvedor-fullstack-nodejs">
          Desenvolvedor Fullstack Node.js & React
        </a>
        <span>Remoto • Sênior • TypeScript</span>
      </div>
    </div>
  </body></html>
`;

const PROGRAMATHOR_VALID_HTML = `
  <html><body>
    <a href="/jobs/12345-backend-engineer-go">
      <div class="cell-list">
        <h3>Backend Engineer Go Pleno</h3>
        <div class="cell-list-content-partner">CloudOps Brasil</div>
        <div class="cell-list-content-metadata">Remoto • Pleno</div>
        <span class="cell-list-content-badge">Go</span>
        <span class="cell-list-content-badge">Kubernetes</span>
      </div>
    </a>
  </body></html>
`;

const FREELAS99_VALID_HTML = `
  <html><body>
    <ul>
      <li class="result-item">
        <h1 class="title">
          <a href="/project/98765-api-typescript-nextjs">API em TypeScript e Next.js</a>
        </h1>
        <div class="item-text">Construção de API REST e painel administrativo em React e Node.js.</div>
        <div class="item-details">Orçamento: R$ 4.000</div>
        <div class="skills"><span>TypeScript</span><span>React</span></div>
      </li>
    </ul>
  </body></html>
`;

async function startMockWorkerServer(
  handler: (
    body: Record<string, unknown>,
    res: http.ServerResponse,
  ) => void,
): Promise<{
  baseUrl: string;
  requests: Record<string, unknown>[];
  close: () => Promise<void>;
}> {
  const requests: Record<string, unknown>[] = [];
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/extract-page") {
      res.writeHead(404);
      res.end("Not found");
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>;
      requests.push(parsed);
      handler(parsed, res);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe("Browser-Use CDP Fallback Engine & Scrapers Integration", () => {
  const originalWorkerEnv = process.env.BROWSER_USE_WORKER_URL;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    delete process.env.BROWSER_USE_WORKER_URL;
    ScraperHealthService.reset();

    mock.method(
      StorageService,
      "upsertJob",
      (jobData: Omit<Job, "id">) => ({
        job: {
          ...jobData,
          id: `mock-${jobData.source}-${jobData.url}`,
        } as Job,
        isNew: true,
      }),
    );
  });

  afterEach(() => {
    mock.restoreAll();
    globalThis.fetch = originalFetch;
    if (originalWorkerEnv === undefined) {
      delete process.env.BROWSER_USE_WORKER_URL;
    } else {
      process.env.BROWSER_USE_WORKER_URL = originalWorkerEnv;
    }
    ScraperHealthService.reset();
  });

  describe("Configuração e degradação graciosa", () => {
    it("deve permanecer desabilitado e retornar null quando BROWSER_USE_WORKER_URL estiver ausente ou vazia", async () => {
      assert.equal(getBrowserUseWorkerUrl(), null);
      assert.equal(isBrowserUseFallbackEnabled(), false);

      let fetchCalled = false;
      const resultUnset = await extractPageWithBrowserUse(
        "https://www.geekhunter.com.br/vagas",
        {
          fetchImpl: async () => {
            fetchCalled = true;
            return new Response("{}");
          },
        },
      );

      assert.equal(resultUnset, null);
      assert.equal(fetchCalled, false);

      process.env.BROWSER_USE_WORKER_URL = "   ";
      assert.equal(isBrowserUseFallbackEnabled(), false);
      assert.equal(
        await extractPageWithBrowserUse("https://www.geekhunter.com.br/vagas"),
        null,
      );
    });

    it("deve falhar graciosamente retornando null quando o worker estiver inacessível ou retornar HTTP 500", async () => {
      process.env.BROWSER_USE_WORKER_URL = "http://127.0.0.1:1";
      const unreachableResult = await extractPageWithBrowserUse(
        "https://programathor.com.br/jobs",
        {
          timeoutMs: 1000,
          fetchImpl: async () => {
            throw new Error("connect ECONNREFUSED");
          },
        },
      );
      assert.equal(unreachableResult, null);

      const errorServer = await startMockWorkerServer((_body, res) => {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Internal error" }));
      });

      try {
        process.env.BROWSER_USE_WORKER_URL = errorServer.baseUrl;
        const result500 = await extractPageWithBrowserUse(
          "https://programathor.com.br/jobs",
        );
        assert.equal(result500, null);
      } finally {
        await errorServer.close();
      }
    });
  });

  describe("Proteção SSRF (somente HTTP/HTTPS público)", () => {
    it("deve rejeitar localhost, RFC1918, link-local, .local, IPv6 privado e protocolos não HTTP(S)", () => {
      const blockedUrls = [
        "http://localhost:3000/vagas",
        "http://sub.localhost/vagas",
        "http://127.0.0.1/vagas",
        "http://127.0.1.1:8080/vagas",
        "http://10.0.0.1/internal",
        "http://172.16.0.1/internal",
        "http://172.31.255.254/internal",
        "http://192.168.0.1/admin",
        "http://169.254.169.254/latest/meta-data/",
        "http://0.0.0.0:9222/json",
        "http://worker.local/extract-page",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://redis:6379/",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://[::ffff:192.168.1.10]/",
        "http://[fe80::1]/",
        "http://[fc00::1]/",
        "file:///etc/passwd",
        "ftp://example.com/jobs",
        "https://user:pass@example.com/jobs",
      ];

      for (const url of blockedUrls) {
        assert.equal(
          isPublicHttpUrl(url),
          false,
          `Esperava que URL fosse bloqueada por SSRF: ${url}`,
        );
      }
    });

    it("deve permitir URLs HTTP/HTTPS públicas válidas e não chamar o worker quando bloqueado por SSRF", async () => {
      const allowedUrls = [
        "https://www.geekhunter.com.br/vagas",
        "https://programathor.com.br/jobs?q=node",
        "https://www.99freelas.com.br/projects",
        "http://172.15.255.1/public",
        "http://172.32.0.1/public",
        "https://8.8.8.8/dns",
      ];

      for (const url of allowedUrls) {
        assert.equal(
          isPublicHttpUrl(url),
          true,
          `Esperava que URL pública fosse permitida: ${url}`,
        );
      }

      process.env.BROWSER_USE_WORKER_URL = "http://browser-use-worker:8000";
      let workerCalled = false;

      const blockedResult = await extractPageWithBrowserUse(
        "http://192.168.1.100/secret",
        {
          fetchImpl: async () => {
            workerCalled = true;
            return new Response("{}");
          },
        },
      );

      assert.equal(blockedResult, null);
      assert.equal(workerCalled, false);
    });
  });

  describe("Camada 1 vs Camada 2 nos Scrapers", () => {
    it("Camada 1 com sucesso não deve acionar o browser-use-worker", async () => {
      const worker = await startMockWorkerServer((_body, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, html: "", blocked_hint: null }));
      });

      try {
        process.env.BROWSER_USE_WORKER_URL = worker.baseUrl;

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith(worker.baseUrl)) {
            return originalFetch(input, init);
          }
          return new Response(GEEKHUNTER_VALID_HTML, {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }) as typeof fetch;

        const scraper = new GeekHunterScraper();
        const jobs = await scraper.scrape({ keywords: ["node"], sources: ["GEEKHUNTER"] }, () => {});

        assert.equal(jobs.length, 1);
        assert.equal(jobs[0].source, "GEEKHUNTER");
        assert.equal(worker.requests.length, 0, "Worker não deve ser chamado quando Camada 1 retorna vagas");
      } finally {
        await worker.close();
      }
    });

    it("deve acionar fallback em HTTP 403/429 (GeekHunter e Programathor) e HTML sem vagas (99Freelas) retornando vagas parseadas", async () => {
      const worker = await startMockWorkerServer((body, res) => {
        const target = String(body.url || "");
        let html = "";
        if (target.includes("geekhunter.com.br")) html = GEEKHUNTER_VALID_HTML;
        if (target.includes("programathor.com.br")) html = PROGRAMATHOR_VALID_HTML;
        if (target.includes("99freelas.com.br")) html = FREELAS99_VALID_HTML;

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            url: target,
            final_url: target,
            title: "Vagas",
            html,
            text: "Vagas",
            links: [],
            blocked_hint: null,
          }),
        );
      });

      try {
        process.env.BROWSER_USE_WORKER_URL = worker.baseUrl;

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith(worker.baseUrl)) {
            return originalFetch(input, init);
          }
          if (url.includes("geekhunter.com.br")) {
            return new Response("Forbidden", { status: 403 });
          }
          if (url.includes("programathor.com.br")) {
            return new Response("Too Many Requests", { status: 429 });
          }
          // 99Freelas retorna HTTP 200 porém sem vagas no HTML inicial
          return new Response("<html><body><div>Carregando...</div></body></html>", {
            status: 200,
            headers: { "Content-Type": "text/html" },
          });
        }) as typeof fetch;

        const geekJobs = await new GeekHunterScraper().scrape(
          { keywords: ["node"], sources: ["GEEKHUNTER"] },
          () => {},
        );
        const progJobs = await new ProgramathorScraper().scrape(
          { keywords: ["go"], sources: ["PROGRAMATHOR"] },
          () => {},
        );
        const freelaJobs = await new Freelas99Scraper().scrape(
          { keywords: ["typescript"], sources: ["FREELAS_99"] },
          () => {},
        );

        assert.equal(geekJobs.length, 1);
        assert.equal(geekJobs[0].company, "Acme Tech");
        assert.equal(ScraperHealthService.isCircuitOpen("GEEKHUNTER"), false);

        assert.equal(progJobs.length, 1);
        assert.equal(progJobs[0].title, "Backend Engineer Go Pleno");
        assert.equal(ScraperHealthService.isCircuitOpen("PROGRAMATHOR"), false);

        assert.equal(freelaJobs.length, 1);
        assert.equal(freelaJobs[0].title, "[Projeto Freelance] API em TypeScript e Next.js");
        assert.equal(ScraperHealthService.isCircuitOpen("FREELAS_99"), false);

        assert.equal(worker.requests.length, 3);
        assert.equal(worker.requests[0].timeout_ms, 20000);
        assert.equal(worker.requests[0].max_html_chars, 250000);
        assert.equal(worker.requests[0].max_text_chars, 50000);
        assert.equal(worker.requests[0].max_links, 100);
      } finally {
        await worker.close();
      }
    });

    it("deve respeitar blocked_hint sem tentar burlar e acionar Circuit Break honestamente", async () => {
      const worker = await startMockWorkerServer((body, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: false,
            url: body.url,
            final_url: body.url,
            title: "Just a moment...",
            html: "<html><body>Verify you are human</body></html>",
            text: "Verify you are human",
            links: [],
            blocked_hint: "cloudflare_turnstile",
          }),
        );
      });

      try {
        process.env.BROWSER_USE_WORKER_URL = worker.baseUrl;

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.startsWith(worker.baseUrl)) {
            return originalFetch(input, init);
          }
          return new Response("Forbidden", { status: 403 });
        }) as typeof fetch;

        const jobs = await new GeekHunterScraper().scrape(
          { keywords: ["node", "react"], sources: ["GEEKHUNTER"] },
          () => {},
        );

        assert.equal(jobs.length, 0);
        assert.equal(
          worker.requests.length,
          1,
          "Deve interromper o loop após circuit break sem insistir nos próximos termos",
        );
        assert.equal(ScraperHealthService.isCircuitOpen("GEEKHUNTER"), true);

        const health = ScraperHealthService.getAllScrapersHealth().find(
          (s) => s.id === "GEEKHUNTER",
        );
        assert.equal(health?.status, "CIRCUIT_OPEN");
        assert.ok(
          health?.lastError?.message.includes("cloudflare_turnstile"),
          "Motivo do circuit break deve registrar blocked_hint honestamente",
        );
      } finally {
        await worker.close();
      }
    });

    it("deve acionar Circuit Break em 403 quando BROWSER_USE_WORKER_URL estiver desabilitado", async () => {
      delete process.env.BROWSER_USE_WORKER_URL;

      globalThis.fetch = (async () => new Response("Forbidden", { status: 403 })) as typeof fetch;

      const jobs = await new ProgramathorScraper().scrape(
        { keywords: ["java"], sources: ["PROGRAMATHOR"] },
        () => {},
      );

      assert.equal(jobs.length, 0);
      assert.equal(ScraperHealthService.isCircuitOpen("PROGRAMATHOR"), true);
    });
  });
});
