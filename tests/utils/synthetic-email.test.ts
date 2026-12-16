import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/db/sqlite';
import { isSyntheticEmail, syntheticEmailSql } from '../../src/utils/synthetic-email';

const SYNTHETIC = [
  // The address that prompted ATY-144: an ATY-78 production register probe.
  'probe-aty112@example.invalid',
  'probe@example.invalid',
  'a@invalid',
  'a@foo.test',
  'a@test',
  'a@foo.example',
  'a@example',
  'a@foo.localhost',
  'a@localhost',
  'a@example.com',
  'a@example.net',
  'a@example.org',
  // Normalisation.
  'PROBE-ATY112@EXAMPLE.INVALID',
  '  probe-aty112@example.invalid  ',
];

const REAL = [
  'dev@acme.com',
  'dev@acme.co.uk',
  'philippe@atypical.consulting',
  // Reserved words that are not the TLD or the registrable domain.
  'invalid@acme.com',
  'test@acme.com',
  'a@notinvalid',
  'a@foo.notinvalid',
  'a@sub.example.com',
  'a@myexample.com',
  'a.test@realcorp.com',
  // Malformed input is not guessed at.
  'no-at-sign',
  'trailing@',
];

describe('isSyntheticEmail', () => {
  it.each(SYNTHETIC)('treats %s as synthetic', (email) => {
    expect(isSyntheticEmail(email)).toBe(true);
  });

  it.each(REAL)('treats %s as a real signup', (email) => {
    expect(isSyntheticEmail(email)).toBe(false);
  });
});

describe('syntheticEmailSql', () => {
  // The SQL predicate is the one the funnel queries actually run. If it drifts
  // from isSyntheticEmail the funnel silently disagrees with the helper, so
  // assert they agree row for row on the same fixtures.
  it('agrees with isSyntheticEmail for every fixture', () => {
    const db = openDatabase(':memory:');
    db.exec('CREATE TABLE probe (email TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO probe (email) VALUES (?)');
    for (const email of [...SYNTHETIC, ...REAL]) {
      insert.run(email);
    }

    const rows = db.prepare(`SELECT email, (${syntheticEmailSql('email')}) AS synthetic FROM probe`).all() as {
      email: string;
      synthetic: number;
    }[];

    expect(rows).toHaveLength(SYNTHETIC.length + REAL.length);
    for (const row of rows) {
      expect({ email: row.email, synthetic: row.synthetic === 1 }).toEqual({
        email: row.email,
        synthetic: isSyntheticEmail(row.email),
      });
    }

    db.close();
  });

  it('supports a qualified column reference', () => {
    expect(syntheticEmailSql('u.email')).toContain('lower(trim(u.email))');
  });
});
