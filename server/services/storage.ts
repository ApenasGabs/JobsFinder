import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { isDeepStrictEqual } from "util";
import { ContractType, Job, SeniorityLevel, WorkModel } from "../types.js";
import { detectSeniority } from "../utils/normalizer.js";
import { TechClassifierService } from "./classifier.js";
import { LoggerService } from "./logger.js";
import { SupabaseSyncService } from "./supabase.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.resolve(__dirname, "../../data");
const DATA_FILE = path.join(DATA_DIR, "jobs.json");
const DEFAULT_JOB_RETENTION_DAYS = 30;

export class StorageService {
  private static jobsMap: Map<string, Job> = new Map();
  private static isInitialized = false;
  private static isDirty = false;
  private static saveTimeout: NodeJS.Timeout | null = null;
  private static readonly MAX_SYNC_QUEUE_SIZE = 500;
  private static syncQueue: Map<string, Job> = new Map();
  private static syncTimeout: NodeJS.Timeout | null = null;
  private static syncRetryCount = 0;
  private static isSyncing = false;

  public static initialize(): void {
    if (this.isInitialized) return;

    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }

      if (fs.existsSync(DATA_FILE)) {
        const content = fs.readFileSync(DATA_FILE, "utf-8");
        const jobs: Job[] = JSON.parse(content);
        let hasMigrated = false;
        for (const job of jobs) {
          if (job.url && job.url.includes(".gupy.io/job/")) {
            job.url = job.url.replace("/job/", "/jobs/");
            hasMigrated = true;
          }
          const inferredSeniority = detectSeniority(job.title || "");
          if (!job.seniorityLevel || job.seniorityLevel === "NAO_INFORMADO") {
            job.seniorityLevel = inferredSeniority;
            hasMigrated = true;
          }
          if (
            job.contractType === "ESTAGIO" &&
            inferredSeniority !== "ESTAGIO" &&
            job.seniorityLevel !== "ESTAGIO"
          ) {
            job.contractType = "CLT";
            hasMigrated = true;
          }
          this.jobsMap.set(job.id, job);
        }
        if (hasMigrated) {
          this.scheduleSave();
        }
        console.log(
          `[Storage] Carregadas ${this.jobsMap.size} vagas do armazenamento local.`,
        );
      }
    } catch (err) {
      console.error("[Storage] Erro ao carregar vagas:", err);
    }
    this.isInitialized = true;
  }

  public static generateJobId(
    source: string,
    url: string,
    title: string,
    company: string,
  ): string {
    const normalizedUrl =
      url && url.includes(".gupy.io/job/")
        ? url.replace("/job/", "/jobs/")
        : url;
    const raw = `${source.toLowerCase()}:${normalizedUrl.trim() || `${company}:${title}`}`;
    return crypto.createHash("md5").update(raw).digest("hex");
  }

  public static upsertJob(jobData: Omit<Job, "id">): {
    job: Job;
    isNew: boolean;
  } {
    this.initialize();

    if (jobData.url && jobData.url.includes(".gupy.io/job/")) {
      jobData.url = jobData.url.replace("/job/", "/jobs/");
    }

    const id = this.generateJobId(
      jobData.source,
      jobData.url,
      jobData.title,
      jobData.company,
    );
    const existing = this.jobsMap.get(id);

    const isTech =
      jobData.isTech !== undefined
        ? jobData.isTech
        : TechClassifierService.isTechSync({ ...jobData, id } as Job);

    if (!isTech) {
      // Descarta vagas comprovadamente fora da área de Tecnologia/TI
      return {
        job: { ...jobData, id, isTech: false } as Job,
        isNew: false,
      };
    }

    const isNew = !existing;
    const hasChanged = isNew || this.hasJobChanged(existing, jobData);

    const job: Job = {
      ...jobData,
      id,
      isTech: true,
      scrapedAt: existing ? existing.scrapedAt : new Date().toISOString(),
      notifiedAt: existing?.notifiedAt ?? null,
      expiredAt: existing?.expiredAt ?? null,
    };

    this.jobsMap.set(id, job);

    // Salva em disco e agenda sincronização apenas se a vaga for nova ou tiver dados alterados
    if (hasChanged) {
      this.scheduleSave();
      if (job.isTech) {
        this.scheduleSync(job);
      }
    }

    return { job, isNew };
  }

  private static readonly COMPARABLE_FIELDS: ReadonlyArray<
    keyof Omit<Job, "id" | "scrapedAt" | "notifiedAt" | "expiredAt" | "isTech">
  > = [
    "title",
    "company",
    "location",
    "workModel",
    "salary",
    "contractType",
    "seniorityLevel",
    "description",
    "stack",
  ];

  /**
   * Compara os dados cadastrais da vaga para evitar I/O e tráfego de rede desnecessários
   */
  private static hasJobChanged(existing: Job, incoming: Omit<Job, "id">): boolean {
    return this.COMPARABLE_FIELDS.some(
      (key) => !isDeepStrictEqual(existing[key], incoming[key]),
    );
  }

  public static deleteJob(jobId: string): boolean {
    this.initialize();
    const existing = this.jobsMap.get(jobId);
    const deleted = this.jobsMap.delete(jobId);
    if (deleted) {
      this.scheduleSave();
      LoggerService.info(
        "STORAGE",
        "JOB_DELETED",
        `Vaga removida: "${existing?.title || jobId}"`,
        { jobId, title: existing?.title, company: existing?.company },
      );
    }
    return deleted;
  }

  public static updateJobTechStatus(
    jobId: string,
    isTech: boolean,
  ): { success: boolean; job?: Job } {
    this.initialize();
    const job = this.jobsMap.get(jobId);
    if (!job) return { success: false };

    job.isTech = isTech;
    TechClassifierService.recordUserFeedback(job.title, isTech);

    if (!isTech) {
      // Se o usuário marcou como Não-TI, remove do banco ativo
      this.jobsMap.delete(jobId);
    }

    this.scheduleSave();
    return { success: true, job };
  }

  public static purgeNonTechJobs(): {
    purgedCount: number;
    remainingCount: number;
    purgedTitles: string[];
    backupFile?: string;
  } {
    this.initialize();

    let backupFile: string | undefined;
    try {
      backupFile = path.join(DATA_DIR, `jobs.backup.${Date.now()}.json`);
      fs.writeFileSync(
        backupFile,
        JSON.stringify(Array.from(this.jobsMap.values()), null, 2),
        "utf-8",
      );
      console.log(
        `[Storage] 🛡️ Backup prévio criado com sucesso em: ${backupFile}`,
      );
    } catch (err) {
      console.error("[Storage] Aviso ao criar backup prévio do purge:", err);
    }

    const purgedTitles: string[] = [];
    for (const [id, job] of this.jobsMap.entries()) {
      const isTech = TechClassifierService.isTechSync(job.title);
      if (!isTech) {
        purgedTitles.push(`${job.title} @ ${job.company}`);
        this.jobsMap.delete(id);
      } else {
        job.isTech = true;
      }
    }

    this.saveToDiskSync();
    console.log(
      `[Storage] 🧹 Purge concluído: ${purgedTitles.length} vagas não-tech removidas. Restam ${this.jobsMap.size} vagas ativas de TI.`,
    );
    LoggerService.info(
      "STORAGE",
      "PURGE_EXECUTED",
      `Expurgo concluído: ${purgedTitles.length} vagas não-TI removidas. Restam ${this.jobsMap.size} vagas ativas.`,
      {
        purgedCount: purgedTitles.length,
        remainingCount: this.jobsMap.size,
        backupFile,
      },
    );

    return {
      purgedCount: purgedTitles.length,
      remainingCount: this.jobsMap.size,
      purgedTitles: purgedTitles.slice(0, 50),
      backupFile,
    };
  }

  public static saveToDiskSync(): void {
    try {
      const list = Array.from(this.jobsMap.values());
      fs.writeFileSync(DATA_FILE, JSON.stringify(list), "utf-8");
      this.isDirty = false;
    } catch (err) {
      console.error(
        "[Storage] Erro ao gravar dados em disco sincronicamente:",
        err,
      );
    }
  }

  public static markAsNotified(jobId: string): void {
    this.initialize();
    const job = this.jobsMap.get(jobId);
    if (job) {
      job.notifiedAt = new Date().toISOString();
      this.scheduleSave();
    }
  }

  public static markSent(jobIds: string[]): number {
    this.initialize();
    if (!jobIds || jobIds.length === 0) return 0;
    const now = new Date().toISOString();
    let count = 0;
    for (const id of jobIds) {
      const job = this.jobsMap.get(id);
      if (job && !job.notifiedAt) {
        job.notifiedAt = now;
        count++;
      }
    }
    if (count > 0) {
      this.scheduleSave();
    }
    return count;
  }

  public static markExpired(jobIds: string[]): number {
    this.initialize();
    if (!jobIds || jobIds.length === 0) return 0;
    const now = new Date().toISOString();
    let count = 0;
    for (const id of jobIds) {
      const job = this.jobsMap.get(id);
      if (job && !job.expiredAt) {
        job.expiredAt = now;
        count++;
      }
    }
    if (count > 0) {
      this.scheduleSave();
    }
    return count;
  }

  public static markAllExistingAsNotified(): void {
    this.initialize();
    const allJobs = Array.from(this.jobsMap.values());
    const hasAnyNotified = allJobs.some((j) => Boolean(j.notifiedAt));
    if (hasAnyNotified) {
      // Não é o primeiro boot do banco; preserva as vagas pendentes (notifiedAt: null) após restarts do container
      return;
    }

    let changed = false;
    const now = new Date().toISOString();
    for (const job of allJobs) {
      if (!job.notifiedAt) {
        job.notifiedAt = now;
        changed = true;
      }
    }
    if (changed) {
      this.scheduleSave(0);
      console.log(
        "[Storage] Cold Start: Todas as vagas pré-existentes foram marcadas como notificadas.",
      );
    }
  }

  public static toggleJobNotified(id: string, notified?: boolean): Job | null {
    this.initialize();
    const job = this.jobsMap.get(id);
    if (!job) return null;

    if (typeof notified === "boolean") {
      job.notifiedAt = notified
        ? job.notifiedAt || new Date().toISOString()
        : null;
    } else {
      job.notifiedAt = job.notifiedAt ? null : new Date().toISOString();
    }

    this.scheduleSave();
    return job;
  }

  public static getJobsByCategory(
    category?: string,
    unnotifiedOnly = false,
  ): Job[] {
    this.initialize();
    const catUpper =
      category && category !== "TODAS" && category !== "ALL"
        ? category.toUpperCase().trim()
        : null;
    const jobs: Job[] = [];

    for (const j of this.jobsMap.values()) {
      if (unnotifiedOnly && (j.notifiedAt || j.expiredAt)) {
        continue;
      }
      if (j.isTech === false || !TechClassifierService.isTechSync(j.title)) {
        continue;
      }
      if (catUpper) {
        const effectiveSeniority =
          !j.seniorityLevel || j.seniorityLevel === "NAO_INFORMADO"
            ? detectSeniority(j.title)
            : j.seniorityLevel.toUpperCase();

        if (catUpper === "ENTRY") {
          if (
            effectiveSeniority !== "ESTAGIO" &&
            effectiveSeniority !== "JUNIOR"
          ) {
            continue;
          }
        } else if (catUpper === "SENIOR_GROUP") {
          if (
            effectiveSeniority !== "PLENO" &&
            effectiveSeniority !== "SENIOR" &&
            effectiveSeniority !== "ESPECIALISTA"
          ) {
            continue;
          }
        } else if (effectiveSeniority !== catUpper) {
          const matchesContract =
            (catUpper === "PJ" ||
              catUpper === "FREELANCER" ||
              catUpper === "CLT") &&
            Boolean(j.contractType) &&
            j.contractType.toUpperCase() === catUpper;
          if (!matchesContract) {
            continue;
          }
        }
      }
      jobs.push(j);
    }

    return jobs;
  }

  public static getUnnotifiedJobs(category?: string): Job[] {
    return this.getJobsByCategory(category, true);
  }

  public static getUnsentJobs(opts?: {
    seniorities?: SeniorityLevel[];
  }): Job[] {
    return this.queryDigestCandidates({
      seniorities: opts?.seniorities,
      onlyUnsent: true,
    });
  }

  public static queryDigestCandidates(opts?: {
    seniorities?: SeniorityLevel[];
    workModel?: WorkModel | "ALL" | string;
    contractType?: ContractType | "ALL" | string;
    source?: string;
    search?: string;
    onlyUnsent?: boolean;
    maxAgeDays?: number;
  }): Job[] {
    this.initialize();
    const onlyUnsent = opts?.onlyUnsent ?? true;
    const cutoff =
      opts?.maxAgeDays && opts.maxAgeDays > 0
        ? Date.now() - opts.maxAgeDays * 24 * 60 * 60 * 1000
        : null;
    const wantedSeniorities =
      opts?.seniorities && opts.seniorities.length > 0
        ? new Set(opts.seniorities.map((s) => s.toUpperCase()))
        : null;
    const wm =
      opts?.workModel && opts.workModel !== "ALL"
        ? opts.workModel.toUpperCase()
        : null;
    const ct =
      opts?.contractType && opts.contractType !== "ALL"
        ? opts.contractType.toUpperCase()
        : null;
    const src =
      opts?.source && opts.source !== "ALL" ? opts.source.toUpperCase() : null;
    const q = opts?.search?.trim() ? opts.search.toLowerCase().trim() : null;

    const jobs: Job[] = [];

    for (const j of this.jobsMap.values()) {
      if (onlyUnsent && (j.notifiedAt || j.expiredAt)) {
        continue;
      }
      if (cutoff !== null) {
        const ts = new Date(j.scrapedAt).getTime();
        if (!Number.isNaN(ts) && ts < cutoff) {
          continue;
        }
      }
      if (wm && (j.workModel || "").toUpperCase() !== wm) {
        continue;
      }
      if (ct && (j.contractType || "").toUpperCase() !== ct) {
        continue;
      }
      if (src && (j.source || "").toUpperCase() !== src) {
        continue;
      }
      if (wantedSeniorities) {
        const effectiveSeniority =
          !j.seniorityLevel || j.seniorityLevel === "NAO_INFORMADO"
            ? detectSeniority(j.title)
            : j.seniorityLevel.toUpperCase();
        const matchesWanted =
          wantedSeniorities.has(effectiveSeniority) ||
          (wantedSeniorities.has("PLENO") &&
            effectiveSeniority === "NAO_INFORMADO");
        if (!matchesWanted) {
          continue;
        }
      }
      if (q) {
        const matchesSearch =
          j.title.toLowerCase().includes(q) ||
          j.company.toLowerCase().includes(q) ||
          (Array.isArray(j.stack) &&
            j.stack.some((s) => s.toLowerCase().includes(q))) ||
          (Boolean(j.description) && j.description!.toLowerCase().includes(q));
        if (!matchesSearch) {
          continue;
        }
      }
      if (j.isTech === false || !TechClassifierService.isTechSync(j.title)) {
        continue;
      }
      jobs.push(j);
    }

    return jobs;
  }

  public static getTechJobsCountSince(since: Date): number {
    this.initialize();
    const cutoff = since.getTime();
    let count = 0;
    for (const job of this.jobsMap.values()) {
      if (job.isTech === false || !TechClassifierService.isTechSync(job.title)) {
        continue;
      }
      const ts = new Date(job.scrapedAt).getTime();
      if (!Number.isNaN(ts) && ts >= cutoff) {
        count++;
      }
    }
    return count;
  }

  public static getWeeklyJobs(since: Date, limit = 100): Job[] {
    this.initialize();
    const cutoff = since.getTime();
    const jobs: Job[] = [];
    for (const job of this.jobsMap.values()) {
      if (job.isTech === false || !TechClassifierService.isTechSync(job.title)) {
        continue;
      }
      const ts = new Date(job.scrapedAt).getTime();
      if (
        (!Number.isNaN(ts) && ts >= cutoff) ||
        (!job.notifiedAt && !job.expiredAt)
      ) {
        jobs.push(job);
      }
    }
    // Mais recentes primeiro
    jobs.sort(
      (a, b) =>
        new Date(b.scrapedAt).getTime() - new Date(a.scrapedAt).getTime(),
    );
    return jobs.slice(0, limit);
  }

  public static upsertBatch(jobs: Array<Omit<Job, "id">>): {
    totalSaved: number;
    totalUpdated: number;
  } {
    let totalSaved = 0;
    let totalUpdated = 0;

    for (const j of jobs) {
      const { isNew } = this.upsertJob(j);
      if (isNew) totalSaved++;
      else totalUpdated++;
    }

    return { totalSaved, totalUpdated };
  }

  public static getJobs(filters?: {
    search?: string;
    source?: string;
    workModel?: WorkModel;
    seniority?: SeniorityLevel;
    contractType?: ContractType;
    notified?: "ALL" | "PENDING" | "NOTIFIED" | string;
    onlyTech?: boolean;
    page?: number;
    pageSize?: number;
  }): { jobs: Job[]; total: number; page: number; pageSize: number } {
    this.initialize();

    const searchQ = filters?.search?.trim()
      ? filters.search.toLowerCase().trim()
      : null;
    const sourceFilter =
      filters?.source && filters.source !== "ALL"
        ? filters.source.toUpperCase()
        : null;
    const workModelFilter =
      filters?.workModel && filters.workModel !== "ALL"
        ? filters.workModel
        : null;
    const seniorityFilter =
      filters?.seniority && filters.seniority !== "ALL"
        ? filters.seniority
        : null;
    const contractFilter =
      filters?.contractType && filters.contractType !== "ALL"
        ? filters.contractType
        : null;
    const notifiedFilter = filters?.notified;
    const onlyTech = Boolean(filters?.onlyTech);

    const all: Job[] = [];
    for (const j of this.jobsMap.values()) {
      if (sourceFilter && j.source.toUpperCase() !== sourceFilter) continue;
      if (workModelFilter && j.workModel !== workModelFilter) continue;
      if (seniorityFilter && j.seniorityLevel !== seniorityFilter) continue;
      if (contractFilter && j.contractType !== contractFilter) continue;
      if (notifiedFilter === "PENDING" && j.notifiedAt) continue;
      if (notifiedFilter === "NOTIFIED" && !j.notifiedAt) continue;
      if (searchQ) {
        const matchesSearch =
          j.title.toLowerCase().includes(searchQ) ||
          j.company.toLowerCase().includes(searchQ) ||
          j.stack.some((s) => s.toLowerCase().includes(searchQ)) ||
          (Boolean(j.description) && j.description!.toLowerCase().includes(searchQ));
        if (!matchesSearch) continue;
      }
      if (
        onlyTech &&
        (j.isTech === false || !TechClassifierService.isTechSync(j.title))
      ) {
        continue;
      }
      all.push(j);
    }

    // Ordena pelas mais recentes
    all.sort(
      (a, b) =>
        new Date(b.scrapedAt).getTime() - new Date(a.scrapedAt).getTime(),
    );

    const page = Math.max(1, filters?.page || 1);
    const pageSize = Math.max(1, filters?.pageSize || 20);
    const total = all.length;
    const startIndex = (page - 1) * pageSize;
    const paginated = all.slice(startIndex, startIndex + pageSize);

    return {
      jobs: paginated,
      total,
      page,
      pageSize,
    };
  }

  public static getStats() {
    this.initialize();

    const bySource: Record<string, number> = {};
    const byModel: Record<string, number> = {};
    const bySeniority: Record<string, number> = {};

    for (const j of this.jobsMap.values()) {
      bySource[j.source] = (bySource[j.source] || 0) + 1;
      byModel[j.workModel] = (byModel[j.workModel] || 0) + 1;
      bySeniority[j.seniorityLevel] = (bySeniority[j.seniorityLevel] || 0) + 1;
    }

    return {
      totalJobs: this.jobsMap.size,
      bySource,
      byModel,
      bySeniority,
    };
  }

  /**
   * Remove vagas antigas já notificadas/expiradas para limitar crescimento contínuo em RAM e disco.
   */
  public static pruneExpiredJobs(maxAgeDays?: number): number {
    this.initialize();
    const envDays = process.env.JOB_RETENTION_DAYS
      ? Number.parseInt(process.env.JOB_RETENTION_DAYS, 10)
      : NaN;
    const retentionDays =
      typeof maxAgeDays === "number"
        ? maxAgeDays
        : Number.isFinite(envDays)
          ? envDays
          : DEFAULT_JOB_RETENTION_DAYS;

    if (retentionDays <= 0) return 0;

    const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    let prunedCount = 0;

    for (const [id, job] of this.jobsMap.entries()) {
      if (!job.notifiedAt && !job.expiredAt) {
        continue;
      }
      const refIso = job.expiredAt || job.notifiedAt || job.scrapedAt;
      const refMs = new Date(refIso).getTime();
      if (!Number.isNaN(refMs) && refMs < cutoffMs) {
        this.jobsMap.delete(id);
        prunedCount++;
      }
    }

    if (prunedCount > 0) {
      this.scheduleSave();
      LoggerService.info(
        "STORAGE",
        "JOBS_PRUNED",
        `Retenção automática removeu ${prunedCount} vaga(s) arquivadas há mais de ${retentionDays} dias (restam ${this.jobsMap.size}).`,
        { prunedCount, retentionDays, remainingCount: this.jobsMap.size },
      );
    }

    return prunedCount;
  }

  public static clearAll(): void {
    this.jobsMap.clear();
    this.scheduleSave(0);
  }

  public static isStorageDirty(): boolean {
    return this.isDirty;
  }

  public static getSyncStatus(): { queueSize: number; retryCount: number; isSyncing: boolean } {
    return {
      queueSize: this.syncQueue.size,
      retryCount: this.syncRetryCount,
      isSyncing: this.isSyncing,
    };
  }

  private static scheduleSave(delayMs = 3000): void {
    this.isDirty = true;
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
    }
    this.saveTimeout = setTimeout(() => {
      this.flushToDisk();
    }, delayMs);
  }

  public static flushToDisk(): void {
    if (!this.isDirty) return;
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      const data = JSON.stringify(Array.from(this.jobsMap.values()));
      fs.writeFileSync(DATA_FILE, data, "utf-8");
      this.isDirty = false;
      console.log(
        `[Storage] Persistidas ${this.jobsMap.size} vagas em ${DATA_FILE}`,
      );
    } catch (err) {
      console.error("[Storage] Erro ao salvar arquivo JSON:", err);
    }
  }

  private static scheduleSync(job: Job, delayMs = 3000): void {
    // Limita tamanho da fila para proteção de memória
    if (this.syncQueue.size >= this.MAX_SYNC_QUEUE_SIZE && !this.syncQueue.has(job.id)) {
      const oldestKey = this.syncQueue.keys().next().value;
      if (oldestKey) this.syncQueue.delete(oldestKey);
    }

    this.syncQueue.set(job.id, job);

    if (this.syncTimeout) {
      return;
    }
    this.syncTimeout = setTimeout(() => {
      this.syncTimeout = null;
      this.flushToSupabase();
    }, delayMs);
  }

  public static getSupabaseSyncStatus(): {
    isConfigured: boolean;
    consecutiveFailures: number;
    pendingQueueSize: number;
    isSyncing: boolean;
  } {
    return {
      isConfigured: SupabaseSyncService.isConfigured(),
      consecutiveFailures: this.syncRetryCount,
      pendingQueueSize: this.syncQueue.size,
      isSyncing: this.isSyncing,
    };
  }

  public static setMockSyncFailures(count: number): void {
    this.syncRetryCount = count;
  }

  private static flushToSupabase(): void {
    if (this.isSyncing || this.syncQueue.size === 0) return;

    if (!SupabaseSyncService.isConfigured()) {
      this.syncQueue.clear();
      this.syncRetryCount = 0;
      return;
    }

    this.isSyncing = true;
    const jobsToSync = Array.from(this.syncQueue.values());
    this.syncQueue.clear();

    SupabaseSyncService.syncBatch(jobsToSync)
      .then((res) => {
        if (!res.success) {
          this.syncRetryCount++;
          const backoffDelay = Math.min(300000, 5000 * Math.pow(2, Math.min(this.syncRetryCount, 6)));

          console.warn(
            `[Storage] ⚠️ Falha ao sincronizar lote com Supabase (tentativa ${this.syncRetryCount}): ${res.error}. Próxima tentativa em ${(backoffDelay / 1000).toFixed(0)}s`,
          );

          // Re-enfileira as vagas respeitando o teto de segurança
          for (const job of jobsToSync) {
            if (this.syncQueue.size < this.MAX_SYNC_QUEUE_SIZE) {
              this.syncQueue.set(job.id, job);
            }
          }

          if (this.syncTimeout) {
            clearTimeout(this.syncTimeout);
          }
          this.syncTimeout = setTimeout(() => {
            this.syncTimeout = null;
            this.flushToSupabase();
          }, backoffDelay);
        } else {
          this.syncRetryCount = 0;
          if (res.count > 0) {
            console.log(`[Storage] ✅ ${res.count} vagas sincronizadas com o Supabase em lote.`);
          }
        }
      })
      .catch((err) => {
        this.syncRetryCount++;
        const backoffDelay = Math.min(300000, 5000 * Math.pow(2, Math.min(this.syncRetryCount, 6)));
        console.warn(`[Storage] ⚠️ Exceção ao sincronizar lote com Supabase:`, err);
        for (const job of jobsToSync) {
          if (this.syncQueue.size < this.MAX_SYNC_QUEUE_SIZE) {
            this.syncQueue.set(job.id, job);
          }
        }
        if (this.syncTimeout) {
          clearTimeout(this.syncTimeout);
        }
        this.syncTimeout = setTimeout(() => {
          this.syncTimeout = null;
          this.flushToSupabase();
        }, backoffDelay);
      })
      .finally(() => {
        this.isSyncing = false;
      });
  }
}
