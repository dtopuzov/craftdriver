/**
 * Throwaway probe (experiment branch only — never merged).
 *
 * Question: does safaridriver drop characters from Element Send Keys, and is
 * it tied to the first fill after a navigation? CI saw 'afariuser',
 * 'keybard-check' and 'kyboard-check' — always the first fill after
 * navigateTo().
 *
 * Round 3: A/B of the library fix (focus before Element Send Keys on Safari)
 * in one run, round-robin: fixOn = shipped behavior, fixOff = fix disabled.
 */
import { describe, it, beforeAll, afterAll, expect } from 'vitest';
import { Browser } from '../src';
import { BROWSER_NAME, EXAMPLES_BASE_URL } from './utils';

const ITERATIONS = Number(process.env.PROBE_ITERATIONS ?? 200);
const TEXT = 'keyboard-check-0123456789';

type Variant = 'fixOn' | 'fixOff';
const VARIANTS: Variant[] = ['fixOn', 'fixOff'];

describe.skipIf(BROWSER_NAME !== 'safari')('safari keystroke probe', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await Browser.launch({ browserName: BROWSER_NAME });
  });
  afterAll(async () => {
    await browser.quit();
  });

  it(
    'measures dropped characters per variant',
    async () => {
      const url = `${EXAMPLES_BASE_URL}/login.html`;
      const stats = Object.fromEntries(
        VARIANTS.map((v) => [v, { runs: 0, drops: 0, samples: [] as string[] }])
      ) as Record<Variant, { runs: number; drops: number; samples: string[] }>;

      for (let i = 0; i < ITERATIONS; i++) {
        for (const variant of VARIANTS) {
          await browser.navigateTo(url);
          if (variant === 'fixOff') process.env.CRAFTDRIVER_PROBE_NO_FOCUS = '1';
          try {
            await browser.fill('#username', TEXT);
          } finally {
            delete process.env.CRAFTDRIVER_PROBE_NO_FOCUS;
          }
          const got = await browser.getValue('#username');
          stats[variant].runs++;
          if (got !== TEXT) {
            stats[variant].drops++;
            stats[variant].samples.push(`#${i}: ${JSON.stringify(got)}`);
          }
        }
      }

      console.log(`PROBE_RESULT ${JSON.stringify(stats)}`);
      for (const v of VARIANTS) {
        console.log(
          `PROBE ${v}: ${stats[v].drops}/${stats[v].runs} mismatched ${stats[v].samples.slice(0, 10).join(' ')}`
        );
      }
      expect(stats.fixOn.runs).toBe(ITERATIONS);
    },
    60 * 60 * 1000
  );
});
