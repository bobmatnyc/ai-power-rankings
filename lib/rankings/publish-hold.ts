/**
 * The one ranking period the publish route must refuse, or null for no hold.
 *
 * #607: January 2027 waits for the wrong package matches to be corrected. To lift the
 * hold, set this to null, deploy, then dispatch `publish-rankings.yml` once before
 * 2027-02-01T00:00Z: the route publishes the month it runs in.
 * Test: `tests/unit/january-publish-hold-607.test.ts`.
 */
export const HELD_PERIOD: string | null = "2027-01";
