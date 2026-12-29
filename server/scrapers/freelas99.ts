import * as cheerio from 'cheerio';
import { BaseScraper } from './base.js';
import { Job, ScrapeOptions } from '../types.js';
import { extractStack } from '../utils/normalizer.js';
import { StorageService } from '../services/storage.js';
import { LoggerService } from '../services/logger.js';
import { ScraperHealthService } from '../services/scraper-health.js';
import { fetchAndParseWithBrowserFallback } from '../engines/browserUseFallback.js';

export function parseFreelas99Html(html: string): Omit<Job, 'id'>[] {
  const $ = cheerio.load(html);
  const parsed: Omit<Job, 'id'>[] = [];
  const scrapedAt = new Date().toISOString();

  $('.result-item, li.project-item').each((_, elem) => {
    const titleLink = $(elem).find('.title a, h1.title a, h1 a, a[href*="/project/"]').first();
    const title = titleLink.text().trim();
    if (!title) return;

    const relativeUrl = titleLink.attr('href') || '';
    if (!relativeUrl || relativeUrl.includes('/project/new')) return;
    const projectUrl = relativeUrl.startsWith('http') ? relativeUrl : `https://www.99freelas.com.br${relativeUrl}`;

    const description = $(elem).find('.item-text, .description').text().trim();
    const info = $(elem).find('.item-details').text().trim();
    const skills = $(elem).find('.skills span').map((_, s) => $(s).text().trim()).get();

    const stack = Array.from(new Set([...skills, ...extractStack(`${title} ${description}`)]));

    parsed.push({
      title: `[Projeto Freelance] ${title}`,
      company: 'Cliente 99Freelas',
      location: 'Remoto Brasil',
      workModel: 'REMOTO' as const,
      contractType: 'FREELANCER' as const,
      seniorityLevel: 'NAO_INFORMADO' as const,
      url: projectUrl,
      source: 'FREELAS_99',
      stack,
      scrapedAt,
      description: `${description.slice(0, 300)}... | ${info}`
    });
  });

  return parsed;
}

export class Freelas99Scraper implements BaseScraper {
  public readonly id = 'FREELAS_99';
  public readonly name = '99Freelas';
  public readonly type = 'FREELANCE' as const;
  public readonly isFastMode = true;

  public async scrape(
    options: ScrapeOptions,
    onJobFound: (job: Job, isNew?: boolean) => void,
    onProgress?: (progress: { message: string; percent?: number }) => void
  ): Promise<Job[]> {
    const keywords = (options.keywords || []).filter(Boolean);
    const searchTerms = keywords.length > 0 ? keywords : ['programacao'];
    const foundJobs: Job[] = [];
    let consecutiveTermErrors = 0;

    for (const term of searchTerms) {
      if (onProgress) {
        onProgress({ message: `Buscando projetos no 99Freelas: "${term}"...`, percent: 50 });
      }

      try {
        const queryParam = term ? `?q=${encodeURIComponent(term)}` : '';
        const url = `https://www.99freelas.com.br/projects${queryParam}`;

        const result = await fetchAndParseWithBrowserFallback({
          url,
          sourceId: 'FREELAS_99',
          sourceName: '99Freelas',
          fetchOptions: {
            timeoutMs: 10000,
            maxRetries: 1,
            source: 'FREELAS_99',
            headers: {
              'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
              'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'pt-BR,pt;q=0.9'
            }
          },
          parseHtml: parseFreelas99Html,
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

        ScraperHealthService.recordTermError('FREELAS_99', term, reason);

        LoggerService.warn(
          'CRAWLER',
          'SCRAPER_TERM_ERROR',
          `99Freelas falhou na busca de "${term}" (${reason}). Continuando demais termos.`,
          { error: reason, term, consecutiveTermErrors }
        );

        if (consecutiveTermErrors >= 3) {
          ScraperHealthService.recordCircuitBreak(
            'FREELAS_99',
            `3 termos consecutivos falharam (último: ${term} - ${reason})`,
            600000
          );
          break;
        }

        continue;
      }
    }

    if (onProgress) {
      onProgress({ message: `99Freelas finalizado: ${foundJobs.length} projetos`, percent: 100 });
    }

    return foundJobs;
  }
}
