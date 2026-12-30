import { describe, expect, it } from "vitest";
import {
  STATUS_FILTER_OPTIONS,
  getConnectionStatus,
  matchesStatusFilter,
  sortProviderCards,
} from "@/app/(dashboard)/dashboard/providers/utils.js";

describe("providers status filter", () => {
  it("exposes expected filter options", () => {
    expect(STATUS_FILTER_OPTIONS.map((o) => o.value)).toEqual([
      "all",
      "active",
      "inactive",
      "none",
    ]);
  });

  it("classifies connection status accurately", () => {
    expect(getConnectionStatus({ total: 0, allDisabled: false }, false)).toBe("none");
    expect(getConnectionStatus({ total: 1, allDisabled: true }, false)).toBe("inactive");
    expect(getConnectionStatus({ total: 1, allDisabled: false }, false)).toBe("active");
    expect(getConnectionStatus({ total: 0, allDisabled: false }, true)).toBe("active");
    expect(matchesStatusFilter("none", { total: 1, allDisabled: true })).toBe(false);
  });
});

describe("provider card order", () => {
  it("ranks connected and ready providers before disabled, unhealthy and unconfigured providers", () => {
    const card = (name, priority, stats = {}, noAuth = false) => ({ info: { name, priority, noAuth }, stats });
    const providers = [
      card("Unconfigured", 0),
      card("Disabled", 1, { allDisabled: true, connected: 1 }),
      card("Unhealthy", 1, { total: 1, connected: 1, hasActiveConnection: false }),
      card("Zulu connected", 20, { hasActiveConnection: true }),
      card("Alpha ready", 20, {}, true),
      card("Priority connected", 10, { hasActiveConnection: true }),
    ];
    expect(sortProviderCards(providers).map(({ info }) => info.name)).toEqual([
      "Priority connected", "Alpha ready", "Zulu connected", "Unconfigured", "Disabled", "Unhealthy",
    ]);
    expect(providers[0].info.name).toBe("Unconfigured");
  });
});
