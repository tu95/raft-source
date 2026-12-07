import { Router } from "express";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface UpstreamUpdateStatus {
  enabled: boolean;
  repo: string;
  currentVersion: string;
  currentTag: string | null;
  latestTag: string | null;
  latestVersion: string | null;
  hasUpdate: boolean;
  releaseUrl: string | null;
  publishedAt: string | null;
  checkedAt: string;
  error?: string;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  sourceRev: number;
}

const DEFAULT_REPO = "botiverse/raft-source";
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const ERROR_TTL_MS = 15 * 60 * 1000; // 15 minutes
const MANUAL_REFRESH_COOLDOWN_MS = 60 * 1000; // 1 minute

function readCurrentServerVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, "../../package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fall through to env fallback.
  }
  return (process.env.npm_package_version || "0.0.0").trim();
}

export function parseUpstreamVersion(raw: string): ParsedSemver | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-source\.(\d+))?/i.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    sourceRev: match[4] ? Number(match[4]) : 0,
  };
}

export function compareParsedSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  return a.sourceRev - b.sourceRev;
}

export function isUpstreamNewer(latestTag: string, currentVersion: string, currentTag: string | null): boolean {
  const latest = parseUpstreamVersion(latestTag);
  const current = parseUpstreamVersion(currentTag || currentVersion);
  if (!latest || !current) return false;
  if (latest.major !== current.major) return latest.major > current.major;
  if (latest.minor !== current.minor) return latest.minor > current.minor;
  if (latest.patch !== current.patch) return latest.patch > current.patch;
  // Only compare -source.N revision when currentTag explicitly declares one.
  if (currentTag && current.sourceRev > 0 && latest.sourceRev > 0) {
    return latest.sourceRev > current.sourceRev;
  }
  return false;
}

function getConfiguredRepo(): string | null {
  const raw = process.env.RAFT_UPSTREAM_UPDATE_REPO;
  if (raw === undefined) return DEFAULT_REPO;
  const trimmed = raw.trim();
  if (!trimmed || /^(off|false|none|0)$/i.test(trimmed)) return null;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) return null;
  return trimmed;
}

function getCacheTtlMs(): number {
  const raw = Number(process.env.RAFT_UPSTREAM_UPDATE_TTL_MS);
  if (Number.isFinite(raw) && raw >= 60_000) return raw;
  return DEFAULT_TTL_MS;
}

const CURRENT_VERSION = readCurrentServerVersion();

let cachedStatus: UpstreamUpdateStatus | null = null;
let cacheExpiresAt = 0;
let lastFetchAt = 0;
let inflightFetch: Promise<UpstreamUpdateStatus> | null = null;

async function fetchLatestFromGitHub(repo: string): Promise<{
  latestTag: string | null;
  releaseUrl: string | null;
  publishedAt: string | null;
}> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "raft-self-host-update-check",
  };
  if (process.env.RAFT_GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.RAFT_GITHUB_TOKEN}`;
  }

  // 1. Prefer official GitHub Releases when present.
  const releaseResp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers,
    signal: AbortSignal.timeout(5000),
  });
  if (releaseResp.ok) {
    const data = (await releaseResp.json()) as {
      tag_name?: string;
      html_url?: string;
      published_at?: string;
    };
    if (typeof data.tag_name === "string" && data.tag_name.trim()) {
      return {
        latestTag: data.tag_name.trim(),
        releaseUrl: data.html_url || `https://github.com/${repo}/releases/tag/${encodeURIComponent(data.tag_name.trim())}`,
        publishedAt: data.published_at || null,
      };
    }
  } else if (releaseResp.status !== 404) {
    throw new Error(`GitHub releases API returned HTTP ${releaseResp.status}`);
  }

  // 2. Fall back to GitHub Tags (release mirrors like botiverse/raft-source publish tags).
  const tagsResp = await fetch(`https://api.github.com/repos/${repo}/tags?per_page=20`, {
    headers,
    signal: AbortSignal.timeout(5000),
  });
  if (!tagsResp.ok) {
    throw new Error(`GitHub tags API returned HTTP ${tagsResp.status}`);
  }
  const tags = (await tagsResp.json()) as Array<{ name?: string }>;
  let bestTag: string | null = null;
  let bestParsed: ParsedSemver | null = null;
  for (const entry of tags) {
    if (typeof entry?.name !== "string") continue;
    const parsed = parseUpstreamVersion(entry.name);
    if (!parsed) continue;
    if (!bestParsed || compareParsedSemver(parsed, bestParsed) > 0) {
      bestParsed = parsed;
      bestTag = entry.name.trim();
    }
  }

  return {
    latestTag: bestTag,
    releaseUrl: bestTag ? `https://github.com/${repo}/releases/tag/${encodeURIComponent(bestTag)}` : null,
    publishedAt: null,
  };
}

async function resolveUpstreamUpdateStatus(forceRefresh: boolean): Promise<UpstreamUpdateStatus> {
  const repo = getConfiguredRepo();
  const currentTag = process.env.RAFT_CURRENT_UPSTREAM_TAG?.trim() || null;
  const now = Date.now();

  if (!repo) {
    return {
      enabled: false,
      repo: "",
      currentVersion: CURRENT_VERSION,
      currentTag,
      latestTag: null,
      latestVersion: null,
      hasUpdate: false,
      releaseUrl: null,
      publishedAt: null,
      checkedAt: new Date(now).toISOString(),
    };
  }

  const canRefreshNow = forceRefresh && now - lastFetchAt >= MANUAL_REFRESH_COOLDOWN_MS;
  if (cachedStatus && now < cacheExpiresAt && !canRefreshNow) {
    return cachedStatus;
  }

  if (inflightFetch) return inflightFetch;

  inflightFetch = (async () => {
    const checkedAt = new Date().toISOString();
    lastFetchAt = Date.now();
    try {
      const latest = await fetchLatestFromGitHub(repo);
      const parsed = latest.latestTag ? parseUpstreamVersion(latest.latestTag) : null;
      const latestVersion = parsed ? `${parsed.major}.${parsed.minor}.${parsed.patch}` : latest.latestTag;
      const hasUpdate = latest.latestTag ? isUpstreamNewer(latest.latestTag, CURRENT_VERSION, currentTag) : false;

      const status: UpstreamUpdateStatus = {
        enabled: true,
        repo,
        currentVersion: CURRENT_VERSION,
        currentTag,
        latestTag: latest.latestTag,
        latestVersion,
        hasUpdate,
        releaseUrl: latest.releaseUrl,
        publishedAt: latest.publishedAt,
        checkedAt,
      };
      cachedStatus = status;
      cacheExpiresAt = Date.now() + getCacheTtlMs();
      return status;
    } catch (err) {
      const message = err instanceof Error ? err.message : "unknown_error";
      const fallback: UpstreamUpdateStatus = {
        enabled: true,
        repo,
        currentVersion: CURRENT_VERSION,
        currentTag,
        latestTag: cachedStatus?.latestTag ?? null,
        latestVersion: cachedStatus?.latestVersion ?? null,
        hasUpdate: cachedStatus?.hasUpdate ?? false,
        releaseUrl: cachedStatus?.releaseUrl ?? null,
        publishedAt: cachedStatus?.publishedAt ?? null,
        checkedAt,
        error: message,
      };
      cachedStatus = fallback;
      cacheExpiresAt = Date.now() + ERROR_TTL_MS;
      return fallback;
    } finally {
      inflightFetch = null;
    }
  })();

  return inflightFetch;
}

const router = Router();

router.get("/", async (req, res) => {
  const forceRefresh = req.query.refresh === "1" || req.query.refresh === "true";
  const status = await resolveUpstreamUpdateStatus(forceRefresh);
  res.setHeader("Cache-Control", "no-store");
  res.json(status);
});

export default router;
