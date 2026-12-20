/**
 * Prints the #516 replay: the recorded 2026-12-18, 12-19 and 12-20 candidate lists through the old
 * and the new selection logic. No network, no database, no paid call.
 * Run: `npx tsx scripts/replay-discovery-516.ts`. Logic and fixture: tests/helpers/discovery-replay-516.ts,
 * tests/fixtures/discovery-replay-516.json.
 */
import { renderFeedReplay, renderReplay } from "../tests/helpers/discovery-replay-516";

console.log(renderReplay());
// The same runs with the vendor feed pass added, from the 2026-12-20 feed snapshots.
console.log(renderFeedReplay());
