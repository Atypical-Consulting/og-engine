/**
 * Synthetic (non-customer) email detection.
 *
 * Probes and smoke tests register real accounts against production — that is
 * deliberate, because a signup path you never exercise is a signup path you
 * cannot trust. The cost is that those rows land in the `users` table and
 * inflate the signup denominator in `getFunnelStats()`.
 *
 * The fix is a predicate, not a delete: RFC 2606 / RFC 6761 reserve
 * `.test`, `.example`, `.invalid` and `.localhost` as TLDs, and reserve
 * `example.com` / `example.net` / `example.org` as second-level domains.
 * None of them can ever resolve to a real customer, so matching on them is
 * safe forever and covers every future probe, not just the one that prompted
 * this. The row stays in the database and stays auditable.
 *
 * `syntheticEmailSql` is the SQL twin of `isSyntheticEmail`. Keep the two in
 * sync — `tests/utils/synthetic-email.test.ts` asserts they agree row for row.
 */

import { normalizeEmail } from './email';

/** Reserved TLDs (RFC 2606 §2, RFC 6761). Matched on the final label. */
const RESERVED_TLDS = ['test', 'example', 'invalid', 'localhost'] as const;

/** Reserved second-level domains (RFC 2606 §3). Matched on the full domain. */
const RESERVED_DOMAINS = ['example.com', 'example.net', 'example.org'] as const;

/**
 * True when `email` belongs to a reserved domain that can never be a real
 * customer. Case- and whitespace-insensitive; a value with no `@` is not
 * synthetic (we do not guess about malformed input).
 */
export function isSyntheticEmail(email: string): boolean {
  const normalized = normalizeEmail(email);
  const at = normalized.lastIndexOf('@');
  if (at < 0) return false;

  const domain = normalized.slice(at + 1);
  if (domain.length === 0) return false;

  if ((RESERVED_DOMAINS as readonly string[]).includes(domain)) return true;

  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  return (RESERVED_TLDS as readonly string[]).includes(tld);
}

/**
 * SQL predicate equivalent to `isSyntheticEmail`, written against a column
 * reference. Interpolate the column name only — never user input.
 *
 * `lower(trim())` mirrors {@link normalizeEmail} rather than trusting the
 * stored value: `normalizeEmail` is applied on write today, but rows predating
 * it are still in the table — `split_identity_emails.non_canonical_rows`
 * reports exactly how many.
 *
 * ```ts
 * `SELECT COUNT(*) FROM users WHERE NOT (${syntheticEmailSql('email')})`
 * ```
 */
export function syntheticEmailSql(column: string): string {
  const clauses = [
    ...RESERVED_TLDS.map((tld) => `lower(trim(${column})) LIKE '%@%.${tld}'`),
    ...RESERVED_TLDS.map((tld) => `lower(trim(${column})) LIKE '%@${tld}'`),
    ...RESERVED_DOMAINS.map((domain) => `lower(trim(${column})) LIKE '%@${domain}'`),
  ];
  return clauses.join(' OR ');
}
