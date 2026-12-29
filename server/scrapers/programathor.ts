import * as cheerio from 'cheerio';
import { BaseScraper } from './base.js';
import { Job, ScrapeOptions } from '../types.js';
import { detectSeniority, detectWorkModel, extractStack } from '../utils/normalizer.js';
import { StorageService } from '../services/storage.js';
import { LoggerService } from '../services/logger.js';
import { ScraperHealthService } from '../services/scraper-health.js';
import { fetchAndParseWithBrowserFallback } from '../engines/browserUseFallback.js';

export function parseProgramathorHtml(html: string): Omit<Job, 'id'>[] {
  const $ = cheerio.load(html);
  const parsed: Omit<Job, 'id'>[] = [];
  const scrapedAt = new Date().toISOString();

  // Seleciona os cartões de vagas do Programathor
  $('.cell-list').each((_, elem) => {
    const title = $(elem).find('h3').first().text().trim();
    if (!title) return;

    const relativeUrl = $(elem).closest('a').attr('href') || $(elem).find('a').attr('href');
    const jobUrl = relativeUrl ? (relativeUrl.startsWith('http') ? relativeUrl : `https://programathor.com.br${relativeUrl}`) : '';

    const company = $(elem).find('.cell-list-content-partner').text().trim() || 'Empresa Confidencial';
    const metadata = $(elem).find('.cell-list-content-metadata').text().trim();
    const badges = $(elem).find('.cell-list-content-badge').map((_, b) => $(b).text().trim()).get();

    const model = detectWorkModel(`${title} ${metadata} ${badges.join(' ')}`);
    const seniority = detectSeniority(`${title} ${metadata}`);
    const stack = Array.from(new Set([...badges, ...extractStack(`${title} ${metadata}`)]));

    parsed.push({
      title,
      company,
      location: metadata.includes('Remoto') ? 'Remoto Brasil' : metadata || 'Brasil',
      workModel: model,
      contractType: 'CLT' as const,
      seniorityLevel: seniority,
      url: jobUrl,
      source: 'PROGRAMATHOR',
      stack,
      scrapedAt,
      description: `${metadata} | Tags: ${badges.join(', ')}`
    });
  });

  return parsed;
}

export class ProgramathorScraper implements BaseScraper {
  public readonly id = 'PROGRAMATHOR';
  public readonly name = 'Programathor';
  public readonly type = 'CLT' as const;
  public readonly isFastMode = true;

  public async scrape(
    options: ScrapeOptions,
    onJobFound: (job: Job, isNew?: boolean) => void,
    onProgress?: (progress: { message: string; percent?: number }) => void
  ): Promise<Job[]> {
    const keywords = (options.keywords || []).filter(Boolean);
    const searchTerms = keywords.length > 0 ? keywords : [''];
    const foundJobs: Job[] = [];

    let consecutiveTermErrors = 0;

    for (const term of searchTerms) {
      if (onProgress) {
        onProgress({ message: `Consultando Programathor: "${term || 'todas'}"...`, percent: 40 });
      }

      try {
        const queryParam = term ? `?q=${encodeURIComponent(term)}` : '';
        const url = `https://programathor.com.br/jobs${queryParam}`;

        const result = await fetchAndParseWithBrowserFallback({
          url,
          sourceId: 'PROGRAMATHOR',
          sourceName: 'Programathor',
          fetchOptions: {
            timeoutMs: 10000,
            maxRetries: 1,
            source: 'PROGRAMATHOR',
            headers: {
              'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
              'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8'
            }
          },
          parseHtml: parseProgramathorHtml,
        });

        if (result.circuitBroken) {
          break;
        }

        if (result.httpError) {
          consecutiveTermErrors++;
          continue;
        }

        for (const jobData of result.items) {
          const { job, isNew } = StorageService.upsertJob(jobData);
          foundJobs.push(job);
          onJobFound(job, isNew);
        }

        consecutiveTermErrors = 0;
      } catch (err: unknown) {
        consecutiveTermErrors++;
        const errMessage = err instanceof Error ? err.message : String(err);
        const isAbort =
          (err instanceof Error && err.name === 'AbortError') ||
          errMessage.includes('aborted');
        const reason = isAbort ? 'Timeout (10s)' : errMessage;

        ScraperHealthService.recordTermError('PROGRAMATHOR', term, reason);

        LoggerService.warn(
          'CRAWLER',
          'SCRAPER_TERM_ERROR',
          `Programathor falhou na busca do termo "${term}" (${reason}). Continuando demais termos.`,
          { error: reason, term, consecutiveTermErrors }
        );

        if (consecutiveTermErrors >= 3) {
          ScraperHealthService.recordCircuitBreak(
            'PROGRAMATHOR',
            `3 termos consecutivos falharam (último: ${term} - ${reason})`,
            600000
          );
          break;
        }

        continue;
      }
    }

    if (onProgress) {
      onProgress({ message: `Programathor finalizado: ${foundJobs.length} vagas`, percent: 100 });
    }

    return foundJobs;
  }
}
