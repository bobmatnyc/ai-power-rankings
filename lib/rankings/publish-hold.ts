/**
 * The one ranking period ("YYYY-MM") the publish route must refuse, or null for no hold.
 *
 * #607: this held 2027-01 while the wrong package matches were corrected. Nothing retries a
 * refused run: if the hold is lifted after the cron on the 1st, dispatch `publish-rankings.yml`
 * once in that UTC month, because the route publishes the month it runs in.
 * Test: `tests/unit/january-publish-hold-607.test.ts`.
 */
export const HELD_PERIOD: string | null = null;
