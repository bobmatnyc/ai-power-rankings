/**
 * Why: #516 — the daily pipeline reads ten vendor feeds, and many suites run the whole pipeline with
 * only the search services stubbed. Without this they would contact the vendors.
 * What: Replaces `fetchDiscoveryFeeds` with one that read no feed, in every test file. A suite that
 * tests the feeds calls `vi.unmock` or its own `vi.mock` on the same module.
 */
import { vi } from "vitest";

vi.mock("../../../lib/services/feed-discovery", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/services/feed-discovery")>()),
  fetchDiscoveryFeeds: async () => ({ items: [], reports: {} }),
}));
