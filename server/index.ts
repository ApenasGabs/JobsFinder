import cors from "cors";
import express, { Request, Response } from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { WhatsAppBot } from "./bot/whatsapp.js";
import {
  createWhatsAppQrRouter,
  createWhatsAppSessionRouter,
} from "./routes/whatsapp-qr.js";
import { LightpandaEngine } from "./engines/lightpanda.js";
import { ScraperRegistry } from "./scrapers/base.js";
import { TechClassifierService } from "./services/classifier.js";
import { CompanyAuditorService } from "./services/company-auditor.js";
import { SheetImporterService } from "./services/sheet-importer.js";
import { ConfigService } from "./services/config.js";
import { CrawlerService } from "./services/crawler.js";
import { LogCategory, LoggerService, LogLevel } from "./services/logger.js";
import { SchedulerService } from "./services/scheduler.js";
import { ScraperHealthService } from "./services/scraper-health.js";
import { StorageService } from "./services/storage.js";
import { AutoUpdaterService } from "./utils/autoUpdater.js";
import {
  ContractType,
  ScrapeOptions,
  SeniorityLevel,
  WorkModel,
} from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_DIR = path.resolve(__dirname, "../dist");

const app = express();
const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3001;
const HOST = process.env.HOST || "0.0.0.0";

app.use(
  cors({
    origin: true,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  }),
);
app.use(express.json());

// Auto-Update no boot (verifica origin/main preservando dados locais e recompila dist/ se o commit mudou)
AutoUpdaterService.runStartupCheck();

// Inicializa os serviços centrais
ConfigService.initializeHotCache().catch((err) => {
  console.warn("[Server] Falha ao hidratar Hot Cache do Supabase no boot (usando fallback local):", err);
});
StorageService.initialize();
ScraperHealthService.initialize();
CrawlerService.initialize();
SchedulerService.initialize();

// Inicializa o Bot do WhatsApp se habilitado ou se configurado para conectar
WhatsAppBot.initialize().catch((err) => {
  console.warn(
    "[Server] WhatsApp Bot aguardando pareamento ou inicialização:",
    err,
  );
});

// 0. Auto-Update & Controle de Versão no Container
app.get("/api/system/auto-update", (req: Request, res: Response) => {
  const checkRemote = req.query.check === "true" || req.query.check === "1";
  res.json(AutoUpdaterService.getStatus(checkRemote));
});

app.post("/api/system/auto-update/config", (req: Request, res: Response) => {
  const { autoUpdateOnStart } = req.body || {};
  const enabled = AutoUpdaterService.setAutoUpdateOnStart(Boolean(autoUpdateOnStart));
  res.json({
    success: true,
    autoUpdateOnStart: enabled,
    status: AutoUpdaterService.getStatus(false),
  });
});

app.post("/api/system/auto-update/trigger", (_req: Request, res: Response) => {
  try {
    const result = AutoUpdaterService.triggerUpdateAndRestart();
    res.json({ success: true, ...result });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || "Erro ao atualizar e reiniciar container",
    });
  }
});

// 1. Health check avançado, telemetria e estatísticas de integridade
app.get("/api/health", (_req: Request, res: Response) => {
  const report = ScraperHealthService.getHealthReport(
    CrawlerService.isScraping(),
  );
  const statusCode = report.status === "unhealthy" ? 503 : 200;
  res.status(statusCode).json(report);
});

// Endpoint dedicado de saúde e métricas detalhadas por fonte de vagas
app.get("/api/scrapers/health", (_req: Request, res: Response) => {
  const sources = ScraperHealthService.getAllScrapersHealth();
  res.json({ sources, count: sources.length });
});

// Endpoint de alertas ativos para monitoramento (Uptime Kuma, Grafana, etc.)
app.get("/api/health/alerts", (_req: Request, res: Response) => {
  const alerts = ScraperHealthService.getActiveAlerts();
  const hasCritical = alerts.some((a) => a.severity === "critical");
  res.status(hasCritical ? 503 : 200).json({ alerts, count: alerts.length });
});

// 2. Configuração centralizada (Leitura e Atualização)
app.get("/api/config", (_req: Request, res: Response) => {
  res.json(ConfigService.getConfig());
});

app.put("/api/config", async (req: Request, res: Response) => {
  try {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      return res.status(400).json({ error: "Payload de configuração inválido" });
    }
    const updated = ConfigService.updateConfig(req.body);
    // Reinicia o agendador se a frequência do cron mudou
    SchedulerService.initialize();
    const supabaseSync = await ConfigService.syncConfigPatchToSupabase(req.body);
    res.json({ success: true, config: updated, supabaseSync });
  } catch (err) {
    res.status(400).json({ error: "Erro ao atualizar configuração" });
  }
});

// 2.1 Gestão e Auditoria de Empresas Monitoradas
app.get("/api/companies/cache", (_req: Request, res: Response) => {
  res.json(ConfigService.getCacheStats());
});

app.post("/api/companies/cache/refresh", async (req: Request, res: Response) => {
  try {
    const persistToDisk = Boolean(req.body?.persistToDisk);
    const stats = await ConfigService.initializeHotCache({ persistToDisk });
    res.json({ success: true, stats });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || "Erro ao atualizar Hot Cache" });
  }
});

app.post("/api/companies/cache/sync", async (req: Request, res: Response) => {
  try {
    const source = req.body?.source === "disk" ? "disk" : "memory";
    const syncResult = await ConfigService.syncAllCompaniesToSupabase({ source });
    const stats =
      syncResult.failedBatches === 0 && req.body?.refresh !== false
        ? await ConfigService.initializeHotCache({
            persistToDisk: Boolean(req.body?.persistToDisk),
          })
        : ConfigService.getCacheStats();
    const ok = syncResult.failedBatches === 0 && !syncResult.error;
    const statusCode = ok
      ? 200
      : syncResult.error === "Supabase não configurado."
        ? 503
        : 502;
    res.status(statusCode).json({
      success: ok,
      sync: syncResult,
      stats,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Erro ao sincronizar empresas com Supabase";
    res.status(500).json({ success: false, error: message });
  }
});

app.get("/api/companies/audit", (_req: Request, res: Response) => {
  res.json({
    isAuditing: CompanyAuditorService.isAuditing(),
    report: CompanyAuditorService.getLastReport(),
  });
});

app.post("/api/companies/audit", async (req: Request, res: Response) => {
  try {
    const { ats, autoDisableBroken, concurrency } = req.body || {};
    const report = await CompanyAuditorService.auditAll({
      ats,
      autoDisableBroken: autoDisableBroken ?? false,
      concurrency: concurrency ? Number(concurrency) : undefined,
    });
    res.json({ success: true, report });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message || "Erro durante auditoria" });
  }
});

app.post("/api/companies/verify", async (req: Request, res: Response) => {
  try {
    const { ats, slug, link } = req.body || {};
    if (!ats || !slug) {
      return res.status(400).json({ success: false, error: "ats e slug são obrigatórios" });
    }
    const result = await CompanyAuditorService.verifySingle(ats, slug, link);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post("/api/companies", (req: Request, res: Response) => {
  try {
    const { ats, company } = req.body || {};
    if (!ats || !company) {
      return res.status(400).json({ success: false, error: "ats e company são obrigatórios" });
    }
    const result = CompanyAuditorService.addCompany(ats, company);
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.status(201).json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post("/api/companies/import-sheet", async (req: Request, res: Response) => {
  try {
    const { source, dryRun, probe, limitTabs } = req.body || {};
    if (!source) {
      return res.status(400).json({
        success: false,
        error: "source (URL do Google Sheets ou caminho do arquivo) é obrigatório.",
      });
    }
    const result = await SheetImporterService.import({
      source,
      dryRun: dryRun ?? false,
      probe: probe ?? true,
      limitTabs,
    });
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || "Erro durante importação da planilha" });
  }
});

app.patch("/api/companies/:ats/:slug", (req: Request, res: Response) => {
  try {
    const { ats, slug } = req.params;
    const result = CompanyAuditorService.updateCompany(ats, slug, req.body || {});
    if (!result.success) {
      return res.status(400).json(result);
    }
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.delete("/api/companies/:ats/:slug", (req: Request, res: Response) => {
  try {
    const { ats, slug } = req.params;
    const result = CompanyAuditorService.deleteCompany(ats, slug);
    if (!result.success) {
      return res.status(404).json(result);
    }
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. Listagem de fontes e status do Lightpanda
app.get("/api/sources", async (_req: Request, res: Response) => {
  const sources = ScraperRegistry.getAll().map((s) => ({
    id: s.id,
    name: s.name,
    type: s.type,
    isFastMode: s.isFastMode,
  }));

  const lightpanda = await LightpandaEngine.checkStatus();

  res.json({
    sources,
    lightpanda,
  });
});

// 4. Consulta de Vagas com Filtros e Paginação
app.get("/api/jobs", (req: Request, res: Response) => {
  const {
    search,
    source,
    workModel,
    seniority,
    contractType,
    notified,
    onlyTech,
    page,
    pageSize,
  } = req.query;

  const result = StorageService.getJobs({
    search: search ? String(search) : undefined,
    source: source ? String(source) : undefined,
    workModel: workModel ? (String(workModel) as WorkModel) : undefined,
    seniority: seniority ? (String(seniority) as SeniorityLevel) : undefined,
    contractType: contractType
      ? (String(contractType) as ContractType)
      : undefined,
    notified: notified ? String(notified) : undefined,
    onlyTech:
      onlyTech !== undefined ? onlyTech === "true" || onlyTech === "1" : false,
    page: page ? parseInt(String(page), 10) : 1,
    pageSize: pageSize ? parseInt(String(pageSize), 10) : 50,
  });

  res.json(result);
});

// Contagem de vagas pendentes de envio por categoria
app.get("/api/jobs/pending-count", (req: Request, res: Response) => {
  const { category } = req.query;
  const jobs = StorageService.getUnnotifiedJobs(
    category ? String(category) : undefined,
  );
  res.json({ count: jobs.length });
});

// Toggle manual de status de envio da vaga
app.patch("/api/jobs/:id/notified", (req: Request, res: Response) => {
  const { id } = req.params;
  const { notified } = req.body;
  const job = StorageService.toggleJobNotified(
    id,
    typeof notified === "boolean" ? notified : undefined,
  );
  if (!job) {
    return res.status(404).json({ error: "Vaga não encontrada" });
  }
  res.json({ success: true, job });
});

// Excluir vaga individual
app.delete("/api/jobs/:id", (req: Request, res: Response) => {
  const deleted = StorageService.deleteJob(req.params.id);
  res.json({ success: deleted });
});

// Expurgo em massa de vagas não-tech
app.post("/api/jobs/purge-non-tech", (_req: Request, res: Response) => {
  const result = StorageService.purgeNonTechJobs();
  res.json({ success: true, ...result });
});

// Curadoria humana de vagas (Feedback do usuário - USER priority)
app.post("/api/classifier/feedback", (req: Request, res: Response) => {
  const { jobId, title, isTech } = req.body;
  if (!title && !jobId) {
    return res.status(400).json({ error: "title ou jobId é obrigatório." });
  }

  if (jobId) {
    const result = StorageService.updateJobTechStatus(jobId, !!isTech);
    return res.json(result);
  }

  const feedback = TechClassifierService.recordUserFeedback(
    String(title),
    !!isTech,
  );
  res.json({ success: true, feedback });
});

// Estatísticas do classificador de tecnologia
app.get("/api/classifier/stats", (_req: Request, res: Response) => {
  res.json(TechClassifierService.getStats());
});

// 5. Limpeza de Vagas
app.delete("/api/jobs", (_req: Request, res: Response) => {
  StorageService.clear();
  res.json({ success: true, message: "Banco de dados de vagas limpo" });
});

// 6. Estatísticas
app.get("/api/stats", (_req: Request, res: Response) => {
  res.json(StorageService.getStats());
});

// 7. ROTAS DO BOT WHATSAPP (BAILEYS)
const whatsappQrAccessToken = process.env.WHATSAPP_QR_TOKEN?.trim() || "";

app.use(
  createWhatsAppSessionRouter({
    getStatus: () => WhatsAppBot.getStatus(),
    resetSession: () => WhatsAppBot.resetSession(),
    reconnect: () => WhatsAppBot.reconnect(),
    accessToken: whatsappQrAccessToken,
  }),
);

app.post("/api/whatsapp/config", (req: Request, res: Response) => {
  const { enabled, targetGroupJid, targetGroupName, targetCategories } =
    req.body;
  const current = ConfigService.getConfig();

  const updatedConfig = ConfigService.updateConfig({
    whatsapp: {
      enabled: enabled ?? current.whatsapp?.enabled ?? false,
      targetGroupJid: targetGroupJid ?? current.whatsapp?.targetGroupJid ?? "",
      targetGroupName:
        targetGroupName ?? current.whatsapp?.targetGroupName ?? "",
      targetCategories: targetCategories ??
        current.whatsapp?.targetCategories ?? ["TODAS"],
      batchSize: current.whatsapp?.batchSize ?? 3,
      batchIntervalMinutes: current.whatsapp?.batchIntervalMinutes ?? 5,
    },
  });

  if (
    updatedConfig.whatsapp?.enabled &&
    updatedConfig.whatsapp?.targetGroupJid
  ) {
    WhatsAppBot.triggerQueueProcessing();
  }

  res.json({ success: true, whatsapp: updatedConfig.whatsapp });
});

app.post("/api/whatsapp/dispatch", async (req: Request, res: Response) => {
  const { category } = req.body;
  const result = await WhatsAppBot.dispatchCategoryJobs(category || "TODAS");
  res.json(result);
});

app.post("/api/whatsapp/digest/preview", (req: Request, res: Response) => {
  try {
    const result = WhatsAppBot.previewCustomDigest(req.body || {});
    res.json(result);
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || "Erro ao gerar preview do digest",
    });
  }
});

app.post("/api/whatsapp/digest/send", async (req: Request, res: Response) => {
  try {
    const result = await WhatsAppBot.sendCustomDigest(req.body || {});
    res.json(result);
  } catch (err: any) {
    res.status(500).json({
      success: false,
      message: err?.message || "Erro ao enviar digest customizado",
      count: 0,
    });
  }
});

app.get("/api/whatsapp/groups", async (req: Request, res: Response) => {
  const force = req.query.force === "true";
  const groups = await WhatsAppBot.getParticipatingGroups(force);
  res.json({ groups });
});

app.post("/api/whatsapp/weekly/trigger", async (req: Request, res: Response) => {
  try {
    const force = req.body?.force !== false;
    const result = await WhatsAppBot.runWeeklySummary({ force });
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || "Erro ao disparar resumo semanal",
    });
  }
});

app.post("/api/whatsapp/digest/trigger", async (req: Request, res: Response) => {
  try {
    const rawKind = req.body?.kind;
    const kind =
      rawKind === "senior" ? "senior" : rawKind === "pleno" ? "pleno" : "entry";
    const force = req.body?.force !== false;
    const result = await WhatsAppBot.runDigest(kind, { force });
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({
      success: false,
      error: err?.message || "Erro ao disparar digest",
    });
  }
});

app.post("/api/whatsapp/test", async (_req: Request, res: Response) => {
  const result = await WhatsAppBot.sendTestMessage();
  res.json(result);
});

// 8. ROTAS DO AGENDADOR (SCHEDULER)
app.get("/api/scheduler/status", (_req: Request, res: Response) => {
  res.json(SchedulerService.getStatus());
});

app.post("/api/scheduler/trigger", async (_req: Request, res: Response) => {
  try {
    const result = await SchedulerService.runScrapeAndNotify();
    res.json({ success: true, result });
  } catch (err: any) {
    res
      .status(500)
      .json({ error: err?.message || "Erro ao disparar varredura agendada" });
  }
});

// 9. STREAMING EM TEMPO REAL VIA SERVER-SENT EVENTS (SSE)
app.get("/api/scrape/stream", async (req: Request, res: Response) => {
  // Configura cabeçalhos SSE
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const sendEvent = (data: any) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  if (CrawlerService.isScraping()) {
    sendEvent({
      type: "error",
      message: "Já existe uma busca em andamento. Aguarde a conclusão.",
    });
    res.end();
    return;
  }

  const keywordsParam = req.query.keywords
    ? String(req.query.keywords)
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean)
    : [];
  const sourcesParam = req.query.sources
    ? String(req.query.sources)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const config = ConfigService.getConfig();
  const keywords =
    keywordsParam.length > 0 ? keywordsParam : config.searchTerms;
  const sources =
    sourcesParam.length > 0
      ? sourcesParam
      : config.sources.filter((s) => s.enabled).map((s) => s.id);

  const options: ScrapeOptions = {
    keywords,
    sources,
    concurrency: 8,
    retainJobs: false,
  };

  // Keep-alive heartbeat para conexões longas
  const heartbeat = setInterval(() => {
    res.write(": heartbeat\n\n");
  }, 15000);

  try {
    await CrawlerService.executeScrape(options, (event) => {
      sendEvent(event);
    });
  } catch (err: any) {
    sendEvent({
      type: "error",
      message: err?.message || "Erro inesperado na busca",
    });
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});

// 8. Disparo síncrono/POST (alternativa ao SSE)
// 10. Disparo síncrono/POST (alternativa ao SSE)
app.post("/api/scrape", async (req: Request, res: Response) => {
  if (CrawlerService.isScraping()) {
    res.status(409).json({ error: "Já existe uma busca em andamento." });
    return;
  }

  const { keywords, sources } = req.body;
  const config = ConfigService.getConfig();

  const options: ScrapeOptions = {
    keywords: keywords || config.searchTerms,
    sources:
      sources || config.sources.filter((s) => s.enabled).map((s) => s.id),
    concurrency: 8,
  };

  try {
    const result = await CrawlerService.executeScrape(options, () => {});
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Erro ao executar crawler" });
  }
});

// 11. ROTAS DE AUDITORIA E TELEMETRIA (LOGS)
app.get("/api/logs", (req: Request, res: Response) => {
  const { category, level, search, limit, since } = req.query;
  const logs = LoggerService.getLogs({
    category: category ? (String(category) as LogCategory) : undefined,
    level: level ? (String(level) as LogLevel) : undefined,
    search: search ? String(search) : undefined,
    limit: limit ? parseInt(String(limit), 10) : 100,
    since: since ? String(since) : undefined,
  });
  const stats = LoggerService.getStats();
  res.json({ logs, stats });
});

app.get("/api/logs/stats", (_req: Request, res: Response) => {
  res.json(LoggerService.getStats());
});

app.get("/api/logs/export", (_req: Request, res: Response) => {
  const logs = LoggerService.exportLogs();
  res.setHeader(
    "Content-Disposition",
    'attachment; filename="querovagas-crawler-logs.json"',
  );
  res.setHeader("Content-Type", "application/json");
  res.json(logs);
});

app.delete("/api/logs", (_req: Request, res: Response) => {
  LoggerService.clearLogs();
  res.json({ success: true, message: "Logs limpos com sucesso" });
});

// Pareamento WhatsApp: QR Code dedicado em /qr (HTML) e /qr.png, antes do fallback da SPA
app.use(
  createWhatsAppQrRouter({
    getStatus: () => WhatsAppBot.getStatus(),
    accessToken: whatsappQrAccessToken,
  }),
);

// Serve o frontend React compilado se existir a pasta dist/
if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.use((req: Request, res: Response, next) => {
    if (req.path.startsWith("/api")) return next();
    res.sendFile(path.join(DIST_DIR, "index.html"));
  });
}

app.listen(PORT, HOST, () => {
  console.log(`====================================================`);
  console.log(`🚀 QueroVagas Crawler Engine rodando em http://${HOST}:${PORT}`);
  console.log(`📡 SSE Stream: http://${HOST}:${PORT}/api/scrape/stream`);
  console.log(`⚙️  Configuração: http://${HOST}:${PORT}/api/config`);
  console.log(`📊 Estatísticas: http://${HOST}:${PORT}/api/stats`);
  console.log(`🤖 WhatsApp Bot: http://${HOST}:${PORT}/api/whatsapp/status`);
  console.log(`📱 Pareamento WhatsApp (QR): http://${HOST}:${PORT}/qr`);
  console.log(`⏰ Scheduler 24/7 ativo`);
  console.log(`====================================================`);
});
