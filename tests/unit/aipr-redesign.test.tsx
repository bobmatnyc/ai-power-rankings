// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { SignupUpdatesButton } from "../../components/auth/signup-updates-button";
import { ContactForm } from "../../components/contact/contact-form";
import { Standings } from "../../components/ranking/standings";
import en from "../../i18n/dictionaries/en.json";

const update = vi.hoisted(() => vi.fn().mockResolvedValue({}));
vi.mock("@clerk/nextjs", () => ({
  ClerkProvider: ({ children }: { children: ReactNode }) => children,
  useUser: () => ({ isLoaded: true, user: { unsafeMetadata: { keep: true }, update } }),
}));
vi.mock("../../components/auth/clerk-direct-components", () => ({
  SignedOutDirect: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/ui/signup-for-updates-modal", () => ({ SignupForUpdatesModal: () => null }));
vi.mock("../../i18n/client", () => ({ useI18n: () => ({ dict: en, lang: "en" }) }));
vi.mock("../../lib/analytics/track", () => ({ trackEvent: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

it("takes both registration links to localized sign-up and back to preferences", () => {
  render(<><SignupUpdatesButton lang="en" header /><SignupUpdatesButton lang="en" /></>);
  const links = screen.getAllByRole("link", { name: "Register for updates" });
  expect(links).toHaveLength(2);
  for (const link of links) {
    const url = new URL((link as HTMLAnchorElement).href);
    expect(url.pathname).toBe("/en/sign-up");
    expect(url.searchParams.get("redirect_url")).toBe("/en/contact/default");
  }
});

it("only saves newsletter consent after the reader opts in", async () => {
  vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "test");
  render(<ContactForm />);
  const checkbox = await screen.findByRole("checkbox");
  expect(update).not.toHaveBeenCalled();
  fireEvent.click(checkbox);
  await waitFor(() => expect(update).toHaveBeenCalledWith({
    unsafeMetadata: { keep: true, newsletter_subscribed: true },
  }));
});

it("preserves board rank, version, tier, zero score and localized destinations", () => {
  render(<Standings lang="fr" dict={en} rows={[{
    rank: 17, tier: "A", previousRank: 18,
    tool: { id: "fixture", name: "Example", version: "2", category: "other", status: "active" },
    scores: { overall: 0, innovation: 0, agentic_capability: 0 }, metrics: {},
  }]} />);
  const cells = screen.getAllByRole("cell");
  expect(cells[0]?.textContent).toBe("17");
  expect(cells[1]?.textContent).toContain("Version 2");
  expect(cells[3]?.textContent).toBe("A");
  expect(cells[4]?.textContent).toContain("↑");
  expect(cells[5]?.textContent).toBe("0.0");
  expect(screen.getByRole("link", { name: /Example/ }).getAttribute("href")).toBe("/fr/tools/fixture");
  expect(screen.getAllByRole("link", { name: "other" })[0]?.getAttribute("href")).toBe("/fr/tools?category=other");
});
