import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { BaseScraper, ScraperRegistry } from "../server/scrapers/base.js";
import { CrawlerService } from "../server/services/crawler.js";
import { StorageService } from "../server/services/storage.js";
import { Job, ScrapeOptions } from "../server/types.js";

class MockMemoryScraper implements BaseScraper {
  public readonly id = "MOCK_MEM_TEST";
  public readonly name = "Mock Memory Scraper";
  public readonly type = "ALL" as const;
  public readonly isFastMode = true;

  public async scrape(
    _options: ScrapeOptions,
    onJobFound: (job: Job, isNew?: boolean) => void,
  ): Promise<Job[]> {
    const job: Job = {
      id: "mock-mem-job-1",
      title: "Desenvolvedor TypeScript Pleno",
      company: "MockTech",
      location: "Remoto",
      workModel: "REMOTO",
      contractType: "CLT",
      seniorityLevel: "PLENO",
      url: "https://mocktech.test/jobs/1",
      source: this.id,
      stack: ["TypeScript"],
      scrapedAt: new Date().toISOString(),
      isTech: true,
    };
    onJobFound(job, true);
    return [job];
  }
}

describe("Memory retention & container runtime guards (APE-2742)", () => {
  const registeredId = "MOCK_MEM_TEST";

  afterEach(() => {
    ScraperRegistry.unregister(registeredId);
  });

  it("should prune expired/notified jobs older than retention window while preserving pending and recent jobs", () => {
    StorageService.initialize();

    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    const recentDate = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const uniqueSuffix = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const oldNotified = StorageService.upsertJob({
      title: "Desenvolvedor Node.js Senior",
      company: "OldCorp",
      location: "Remoto",
      workModel: "REMOTO",
      contractType: "CLT",
      seniorityLevel: "SENIOR",
      url: `https://oldcorp.test/jobs/old-notified-${uniqueSuffix}`,
      source: "GUPY",
      stack: ["Node"],
      isTech: true,
      scrapedAt: oldDate,
      notifiedAt: oldDate,
    });
    // Force old timestamps since upsertJob sets scrapedAt=now on insert
    oldNotified.job.scrapedAt = oldDate;
    oldNotified.job.notifiedAt = oldDate;

    const oldPending = StorageService.upsertJob({
      title: "Engenheiro de Software Backend",
      company: "PendingCorp",
      location: "Remoto",
      workModel: "REMOTO",
      contractType: "CLT",
      seniorityLevel: "PLENO",
      url: `https://pendingcorp.test/jobs/old-pending-${uniqueSuffix}`,
      source: "GUPY",
      stack: ["Node"],
      isTech: true,
      scrapedAt: oldDate,
    });
    oldPending.job.scrapedAt = oldDate;
    oldPending.job.notifiedAt = null;
    oldPending.job.expiredAt = null;

    const recentNotified = StorageService.upsertJob({
      title: "Desenvolvedor React Pleno",
      company: "RecentCorp",
      location: "Remoto",
      workModel: "REMOTO",
      contractType: "CLT",
      seniorityLevel: "PLENO",
      url: `https://recentcorp.test/jobs/recent-${uniqueSuffix}`,
      source: "GUPY",
      stack: ["React"],
      isTech: true,
      scrapedAt: recentDate,
      notifiedAt: recentDate,
    });
    recentNotified.job.scrapedAt = recentDate;
    recentNotified.job.notifiedAt = recentDate;

    const pruned = StorageService.pruneExpiredJobs(30);
    assert.ok(pruned >= 1, "Deve podar a vaga notificada com mais de 30 dias");

    const remainingOldNotified = StorageService.getJobs({ search: `old-notified-${uniqueSuffix}` });
    assert.equal(remainingOldNotified.total, 0);

    const remainingPending = StorageService.getJobs({ search: "PendingCorp", pageSize: 100 });
    assert.ok(
      remainingPending.jobs.some((j) => j.id === oldPending.job.id),
      "Vaga pendente sem notifiedAt/expiredAt deve ser preservada",
    );

    const remainingRecent = StorageService.getJobs({ search: "RecentCorp", pageSize: 100 });
    assert.ok(
      remainingRecent.jobs.some((j) => j.id === recentNotified.job.id),
      "Vaga notificada recente (<30d) deve ser preservada",
    );

    StorageService.deleteJob(oldPending.job.id);
    StorageService.deleteJob(recentNotified.job.id);
  });

  it("should skip retaining full job array in CrawlerService when retainJobs is false", async () => {
    CrawlerService.initialize();
    ScraperRegistry.register(new MockMemoryScraper());

    const res = await CrawlerService.executeScrape(
      {
        keywords: ["typescript"],
        sources: [registeredId],
        retainJobs: false,
      },
      () => undefined,
    );

    assert.equal(res.totalFound, 1);
    assert.equal(res.jobs.length, 0);
  });

  it("should enforce NODE_OPTIONS max-old-space-size >= 384 and git in container manifests", () => {
    const rootDir = process.cwd();
    const dockerfile = fs.readFileSync(path.join(rootDir, "Dockerfile"), "utf-8");
    const compose = fs.readFileSync(path.join(rootDir, "docker-compose.yml"), "utf-8");
    const zimaCompose = fs.readFileSync(path.join(rootDir, "docker-compose.zimaos.yml"), "utf-8");

    assert.match(dockerfile, /NODE_OPTIONS="--max-old-space-size=384"/);
    assert.match(dockerfile, /apk add --no-cache git/);
    assert.match(compose, /--max-old-space-size=384/);
    assert.match(zimaCompose, /--max-old-space-size=384/);
    assert.match(zimaCompose, /apk add --no-cache git/);
  });
});
