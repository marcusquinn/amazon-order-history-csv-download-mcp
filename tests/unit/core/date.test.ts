/**
 * Tests for date parsing utilities.
 */

import {
  normalizeDateString,
  parseDate,
  dateToIsoString,
  extractLocalizedOrderDate,
} from '../../../src/core/utils/date';
import { ORDER_CSV_COLUMNS } from '../../../src/tools/csv-columns';

describe('date parsing', () => {
  describe('normalizeDateString', () => {
    test('US format: October 14, 2024', () => {
      expect(normalizeDateString('October 14, 2024')).toBe('2024-10-14');
    });

    test('US format short: Oct 14, 2024', () => {
      expect(normalizeDateString('Oct 14, 2024')).toBe('2024-10-14');
    });

    test('UK format: 14 October 2024', () => {
      expect(normalizeDateString('14 October 2024')).toBe('2024-10-14');
    });

    test('UK format short: 14 Oct 2024', () => {
      expect(normalizeDateString('14 Oct 2024')).toBe('2024-10-14');
    });

    test('German format: 14. Oktober 2024', () => {
      expect(normalizeDateString('14. Oktober 2024')).toBe('2024-10-14');
    });

    test('German format: 29 Dezember 2017', () => {
      expect(normalizeDateString('29 Dezember 2017')).toBe('2017-12-29');
    });

    test('French format: 14 octobre 2024', () => {
      expect(normalizeDateString('14 octobre 2024')).toBe('2024-10-14');
    });

    test('Spanish format: 14 de octubre de 2024', () => {
      expect(normalizeDateString('14 de octubre de 2024')).toBe('2024-10-14');
    });

    test('Italian format: 22. luglio 2016', () => {
      expect(normalizeDateString('22. luglio 2016')).toBe('2016-07-22');
    });

    test('Japanese format: 2024年10月14日', () => {
      expect(normalizeDateString('2024年10月14日')).toBe('2024-10-14');
    });

    test('ISO format passthrough: 2024-10-14', () => {
      expect(normalizeDateString('2024-10-14')).toBe('2024-10-14');
    });

    test('null input returns null', () => {
      expect(normalizeDateString('')).toBe(null);
    });

    test('German accented month: 14. März 2026 and 14. Mär. 2026', (): void => {
      expect(normalizeDateString('14. März 2026')).toBe('2026-03-14');
      expect(normalizeDateString('14. Mär. 2026')).toBe('2026-03-14');
    });

    test('French accented months: février, fév, août, décembre', (): void => {
      expect(normalizeDateString('14 février 2026')).toBe('2026-02-14');
      expect(normalizeDateString('14 fév 2026')).toBe('2026-02-14');
      expect(normalizeDateString('14 août 2026')).toBe('2026-08-14');
      expect(normalizeDateString('14 décembre 2026')).toBe('2026-12-14');
    });
  });

  describe('extractLocalizedOrderDate', () => {
    test('extracts German order placed dates including März', (): void => {
      const oct = extractLocalizedOrderDate(
        'Bestellung aufgegeben\n14. Oktober 2026\nSumme 29,99 €',
      );
      expect(dateToIsoString(oct)).toBe('2026-10-14');

      const mar = extractLocalizedOrderDate(
        'Bestellung aufgegeben\n3. März 2026\nSumme 12,00 €',
      );
      expect(dateToIsoString(mar)).toBe('2026-03-03');
    });

    test('extracts French, Spanish, Japanese, and English dates', (): void => {
      expect(
        dateToIsoString(
          extractLocalizedOrderDate('Commande effectuée\n14 février 2026'),
        ),
      ).toBe('2026-02-14');
      expect(
        dateToIsoString(
          extractLocalizedOrderDate('Pedido realizado\n14 de octubre de 2026'),
        ),
      ).toBe('2026-10-14');
      expect(
        dateToIsoString(
          extractLocalizedOrderDate('注文日\n2026年10月14日'),
        ),
      ).toBe('2026-10-14');
      expect(
        dateToIsoString(
          extractLocalizedOrderDate('Order placed\nOctober 31, 2026'),
        ),
      ).toBe('2026-10-31');
    });
  });

  describe('CSV date column formatting', () => {
    test('preserves local calendar date without UTC day shift', (): void => {
      const dateCol = ORDER_CSV_COLUMNS.find((c) => c.key === 'date');
      expect(dateCol).toBeDefined();
      if (!dateCol) return;

      const parsed = parseDate('31 October 2026');
      expect(
        dateCol.getValue({
          id: '123-4567890-1234567',
          orderId: '123-4567890-1234567',
          date: parsed,
          total: {
            amount: 10,
            currency: 'EUR',
            currencySymbol: '€',
            formatted: '€10.00',
          },
          region: 'de',
          detailUrl: 'https://www.amazon.de/order-details',
        }),
      ).toBe('2026-10-31');
    });
  });

  describe('parseDate', () => {
    test('parses US format to Date object', () => {
      const date = parseDate('October 14, 2024');
      expect(date).toBeInstanceOf(Date);
      expect(date?.getFullYear()).toBe(2024);
      expect(date?.getMonth()).toBe(9); // 0-indexed
      expect(date?.getDate()).toBe(14);
    });

    test('returns null for invalid date', () => {
      expect(parseDate('invalid')).toBe(null);
    });
  });

  describe('dateToIsoString', () => {
    test('formats Date to ISO string', () => {
      const date = new Date(2024, 9, 14); // October 14, 2024
      expect(dateToIsoString(date)).toBe('2024-10-14');
    });

    test('returns empty string for null', () => {
      expect(dateToIsoString(null)).toBe('');
    });
  });
});
