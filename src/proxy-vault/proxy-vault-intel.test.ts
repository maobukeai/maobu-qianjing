import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { buildNewProfile } from "../create.ts";
import { listProfileEvents } from "../profile-timeline.ts";
import { ProfileStore } from "../store.ts";
import {
  analyzeProxyVaultIntel,
  autoMatchProxyVault,
  dedupeProxyVault,
  exportProxyVault,
  suggestTimezoneForCountry,
} from "./proxy-vault-intel.ts";
import { ProxyVaultStore } from "./proxy-vault-store.ts";

function makeStore(): ProfileStore {
  return new ProfileStore(":memory:", { protection: { key: randomBytes(32) } });
}

describe("proxy-vault-intel", () => {
  test("analyzeProxyVaultIntel computes isolationScore (0..100) and all KPI counters accurately", () => {
    const cleanIntel = analyzeProxyVaultIntel(
      [
        {
          id: "pxv_1",
          lastStatus: "working",
          lastLatencyMs: 75,
          boundProfiles: [{ id: "p1", platform: "x.com", running: false }],
          riskLevel: "none",
        },
        {
          id: "pxv_2",
          lastStatus: "working",
          lastLatencyMs: 120,
          boundProfiles: [],
          riskLevel: "none",
        },
      ],
      [
        { id: "p1", proxy: { type: "http", host: "1.1.1.1", port: "8080", user: "", pass: "" }, running: false },
      ],
    );
    expect(cleanIntel).toEqual({
      isolationScore: 100,
      totalProxies: 2,
      reachableCount: 2,
      fastCount: 2,
      unboundFreeCount: 1,
      dedicated1to1Count: 1,
      sharedRiskCount: 0,
      failedCount: 0,
      unboundStoppedProfilesCount: 0,
    });

    const riskyIntel = analyzeProxyVaultIntel(
      [
        {
          id: "pxv_1",
          lastStatus: "working",
          lastLatencyMs: 90,
          boundProfiles: [
            { id: "p1", platform: "x.com", running: false },
            { id: "p2", platform: "x.com", running: false },
          ],
          riskLevel: "high",
        },
        {
          id: "pxv_2",
          lastStatus: "failed",
          lastLatencyMs: 40, // failed entries must not be counted as fast
          boundProfiles: [],
          riskLevel: "none",
        },
        {
          id: "pxv_3",
          lastStatus: "unchecked",
          lastLatencyMs: null,
          boundProfiles: [],
          riskLevel: "none",
        },
      ],
      [
        { id: "p1", proxy: { type: "http", host: "1.1.1.1", port: "8080", user: "", pass: "" } },
        { id: "p2", proxy: { type: "http", host: "1.1.1.1", port: "8080", user: "", pass: "" } },
        { id: "p3", proxy: null }, // stopped & unbound
        { id: "p4", proxy: null }, // running -> excluded from unboundStoppedProfilesCount
      ],
      { runningProfileIds: new Set(["p4"]) },
    );

    expect(riskyIntel.totalProxies).toBe(3);
    expect(riskyIntel.reachableCount).toBe(1);
    expect(riskyIntel.fastCount).toBe(1);
    expect(riskyIntel.unboundFreeCount).toBe(1);
    expect(riskyIntel.dedicated1to1Count).toBe(0);
    expect(riskyIntel.sharedRiskCount).toBe(1);
    expect(riskyIntel.failedCount).toBe(1);
    expect(riskyIntel.unboundStoppedProfilesCount).toBe(1);
    expect(riskyIntel.isolationScore).toBeGreaterThanOrEqual(0);
    expect(riskyIntel.isolationScore).toBeLessThan(80);
  });

  test("suggestTimezoneForCountry resolves country codes and US regions", () => {
    expect(suggestTimezoneForCountry("US", "CA")).toBe("America/Los_Angeles");
    expect(suggestTimezoneForCountry("US", "NY")).toBe("America/New_York");
    expect(suggestTimezoneForCountry("JP")).toBe("Asia/Tokyo");
    expect(suggestTimezoneForCountry("GB")).toBe("Europe/London");
    expect(suggestTimezoneForCountry("")).toBeNull();
  });

  test("autoMatchProxyVault prefers working low-latency proxies, avoids same-platform exit IP collisions, respects dryRun, aligns geo, and records timeline events", () => {
    const store = makeStore();
    try {
      const vault = new ProxyVaultStore(store);

      // Existing bound proxy on x.com using exit IP 198.51.100.10
      const boundProfile = buildNewProfile({ name: "X-Bound", group: "Social", platform: "x.com" }, () => false);
      boundProfile.id = "p_bound";
      store.upsertProfile(boundProfile);
      const boundProxy = vault.create({
        name: "Bound-US",
        group: "US",
        type: "http",
        host: "198.51.100.1",
        port: 8080,
        user: "bound_u",
        pass: "BOUND_SECRET_PASS",
      });
      vault.recordCheckResult(boundProxy.id, {
        status: "working",
        latencyMs: 50,
        ip: "198.51.100.10",
        country: "US",
        region: "NY",
      });
      vault.bindProfiles({ proxyIds: [boundProxy.id], profileIds: [boundProfile.id], mode: "single" });

      // Candidate 1: working, fastest (40ms), SAME exit IP 198.51.100.10 -> must NOT go to x.com, OK for tiktok.com
      const pxSameExit = vault.create({
        name: "US-SameExit-Fast",
        group: "US",
        type: "socks5",
        host: "198.51.100.2",
        port: 1080,
        user: "u2",
        pass: "TOP_SECRET_2",
      });
      vault.recordCheckResult(pxSameExit.id, {
        status: "working",
        latencyMs: 40,
        ip: "198.51.100.10",
        country: "US",
        region: "CA",
      });

      // Candidate 2: working, 85ms, unique JP exit IP -> should go to x.com
      const pxJp = vault.create({
        name: "JP-Clean",
        group: "US",
        type: "socks5",
        host: "198.51.100.3",
        port: 1080,
        user: "u3",
        pass: "TOP_SECRET_3",
      });
      vault.recordCheckResult(pxJp.id, {
        status: "working",
        latencyMs: 85,
        ip: "203.0.113.77",
        country: "JP",
      });

      // Candidate 3: unchecked fallback
      const pxUnchecked = vault.create({
        name: "Unchecked-Fallback",
        group: "US",
        type: "http",
        host: "198.51.100.4",
        port: 8080,
      });

      // Candidate 4: failed -> never matched
      const pxFailed = vault.create({
        name: "Dead-Proxy",
        group: "US",
        type: "http",
        host: "198.51.100.5",
        port: 8080,
      });
      vault.recordCheckResult(pxFailed.id, { status: "failed", latencyMs: null });

      // Profiles: p_a (x.com), p_b (tiktok.com), p_c (reddit.com), p_running (running -> skipped)
      const pA = buildNewProfile({ name: "X-Alpha", group: "Social", platform: "x.com" }, () => false);
      pA.id = "p_a";
      const pB = buildNewProfile({ name: "TT-Beta", group: "Social", platform: "tiktok.com" }, () => false);
      pB.id = "p_b";
      const pC = buildNewProfile({ name: "RD-Gamma", group: "Social", platform: "reddit.com" }, () => false);
      pC.id = "p_c";
      const pRunning = buildNewProfile({ name: "Running-Env", group: "Social", platform: "x.com" }, () => false);
      pRunning.id = "p_run";
      store.upsertProfile(pA);
      store.upsertProfile(pB);
      store.upsertProfile(pC);
      store.upsertProfile(pRunning);
      store.recordLaunch({
        profileId: "p_run",
        pid: 12345,
        debugPort: 9222,
        ws: "ws://127.0.0.1:9222/devtools/browser/test",
        startedAt: Date.now(),
      });

      // Dry-run with includeUnchecked: false -> only 2 working proxies match p_a and p_b
      const dryNoUnchecked = autoMatchProxyVault(store, vault, {
        dryRun: true,
        includeUnchecked: false,
        alignGeo: true,
      });
      expect(dryNoUnchecked.dryRun).toBe(true);
      expect(dryNoUnchecked.pairs).toHaveLength(2);
      expect(dryNoUnchecked.unmatchedProfilesCount).toBe(1);
      expect(dryNoUnchecked.remainingFreeProxiesCount).toBe(0);
      // p_a (x.com) MUST skip pxSameExit (198.51.100.10 already used on x.com) and get pxJp
      const pairA = dryNoUnchecked.pairs.find((p) => p.profileId === "p_a")!;
      expect(pairA.proxyId).toBe(pxJp.id);
      expect(pairA.exitCountry).toBe("JP");
      expect(pairA.suggestedTimezone).toBe("Asia/Tokyo");
      // p_b (tiktok.com) can safely receive fastest pxSameExit
      const pairB = dryNoUnchecked.pairs.find((p) => p.profileId === "p_b")!;
      expect(pairB.proxyId).toBe(pxSameExit.id);
      expect(pairB.suggestedTimezone).toBe("America/Los_Angeles");
      // Zero credentials leaked & zero writes in dryRun
      expect(JSON.stringify(dryNoUnchecked)).not.toContain("TOP_SECRET");
      expect(store.getProfile("p_a")!.proxy).toBeNull();

      // Apply with includeUnchecked: true & alignGeo: true
      const applied = autoMatchProxyVault(store, vault, {
        dryRun: false,
        includeUnchecked: true,
        alignGeo: true,
      });
      expect(applied.dryRun).toBe(false);
      if (!applied.dryRun) {
        expect(applied.matchedCount).toBe(3);
      }
      expect(applied.unmatchedProfilesCount).toBe(0);
      expect(applied.remainingFreeProxiesCount).toBe(0);
      expect(applied.pairs.find((p) => p.profileId === "p_c")?.proxyId).toBe(pxUnchecked.id);

      // Verify profile mutations, geo alignment, and timeline events
      const updatedA = store.getProfile("p_a")!;
      expect(updatedA.proxy?.host).toBe("198.51.100.3");
      expect(updatedA.timezone).toBe("Asia/Tokyo");
      expect(updatedA.locale).toBe("ja-JP");

      const updatedB = store.getProfile("p_b")!;
      expect(updatedB.proxy?.host).toBe("198.51.100.2");
      expect(updatedB.timezone).toBe("America/Los_Angeles");
      expect(updatedB.locale).toBe("en-US");

      expect(store.getProfile("p_run")!.proxy).toBeNull();

      const eventsA = listProfileEvents(store, "p_a");
      expect(eventsA.events.some((ev) => ev.eventType === "proxy.vault_bound" && ev.status === "ok")).toBe(true);
    } finally {
      store.close();
    }
  });

  test("dedupeProxyVault preserves bound and highest-quality primary entries and deletes redundant unbound duplicates", () => {
    const store = makeStore();
    try {
      const vault = new ProxyVaultStore(store);

      // Group 1: same type+host+port+user with one bound entry and one unbound entry (even with different pass)
      const g1Bound = vault.create({ name: "G1-Bound", type: "http", host: "198.51.100.20", port: 8080, user: "alice", pass: "p1" });
      const g1Extra = vault.create({ name: "G1-Extra", type: "http", host: "198.51.100.20", port: 8080, user: "alice", pass: "p2" });
      const p1 = buildNewProfile({ name: "BoundEnv", group: "Ops" }, () => false);
      p1.id = "p_dedupe1";
      store.upsertProfile(p1);
      vault.bindProfiles({ proxyIds: [g1Bound.id], profileIds: [p1.id], mode: "single" });

      // Group 2: two unbound duplicates — keep working one, remove unchecked one
      const g2Unchecked = vault.create({ name: "G2-Unchecked", type: "socks5", host: "198.51.100.21", port: 1080, user: "bob", pass: "s1" });
      const g2Working = vault.create({ name: "G2-Working", type: "socks5", host: "198.51.100.21", port: 1080, user: "bob", pass: "s1" });
      vault.recordCheckResult(g2Working.id, { status: "working", latencyMs: 65 });

      // Dry run
      const preview = dedupeProxyVault(vault, { dryRun: true });
      expect(preview.dryRun).toBe(true);
      expect(preview.duplicateGroups).toBe(2);
      expect(preview.removedCount).toBe(0);
      expect(preview.removableIds).toEqual([g1Extra.id, g2Unchecked.id].sort());
      expect(vault.list({}).items).toHaveLength(4);

      // Apply
      const applied = dedupeProxyVault(vault, { dryRun: false });
      expect(applied.dryRun).toBe(false);
      expect(applied.duplicateGroups).toBe(2);
      expect(applied.removedCount).toBe(2);
      const remainingIds = vault.list({}).items.map((item) => item.id).sort();
      expect(remainingIds).toEqual([g1Bound.id, g2Working.id].sort());
    } finally {
      store.close();
    }
  });

  test("exportProxyVault supports redacted (zero credentials), uri, and csv formats with filtering", () => {
    const store = makeStore();
    try {
      const vault = new ProxyVaultStore(store);
      const p1 = vault.create({
        name: "US, Primary",
        group: "US",
        type: "socks5",
        host: "198.51.100.30",
        port: 1080,
        user: "u_us",
        pass: "SECRET_US_PASS",
        refreshUrl: "https://rotate.example/us?k=SECRET_TOKEN",
        notes: "line1",
      });
      const p2 = vault.create({
        name: "IPv6 Node",
        group: "EU",
        type: "http",
        host: "2001:db8::1",
        port: 8080,
      });

      const redacted = exportProxyVault(vault, { format: "redacted" });
      expect(redacted.count).toBe(2);
      expect(redacted.content).toContain("socks5://198.51.100.30:1080");
      expect(redacted.content).toContain("http://[2001:db8::1]:8080");
      expect(redacted.content).not.toContain("SECRET_US_PASS");
      expect(redacted.content).not.toContain("u_us");
      expect(redacted.content).not.toContain("SECRET_TOKEN");

      const uri = exportProxyVault(vault, { ids: [p1.id], format: "uri" });
      expect(uri.count).toBe(1);
      expect(uri.content).toBe("socks5://u_us:SECRET_US_PASS@198.51.100.30:1080");

      const csv = exportProxyVault(vault, { group: "US", format: "csv" });
      expect(csv.count).toBe(1);
      expect(csv.filename).toBe("proxy-vault-export.csv");
      expect(csv.content.split("\n")[0]).toBe("name,group,type,host,port,user,pass,refreshUrl,notes");
      expect(csv.content).toContain('"US, Primary"');
      expect(csv.content).toContain("SECRET_US_PASS");
      expect(csv.content).not.toContain(p2.host);
    } finally {
      store.close();
    }
  });
});
