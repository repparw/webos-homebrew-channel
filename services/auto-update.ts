import path from 'path';
import url from 'url';
import type fetch from 'node-fetch';

import { asyncMkdir, asyncReadFile, asyncRename, asyncUnlink, asyncWriteFile } from './adapter';
import { compareSemver, isVersionNewer } from './semver';

export const DEFAULT_REPOSITORY_URL = 'https://repo.webosbrew.org/api/apps.json';
export const ALLOWED_INTERVALS = ['1h', '6h', '12h', '1d'] as const;
export type AutoUpdateInterval = (typeof ALLOWED_INTERVALS)[number];

export const BASE_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6 hours
export const MAX_BACKOFF_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const CATALOG_FETCH_TIMEOUT_MS = 30 * 1000; // 30 seconds

export interface AutoUpdateConfig {
  enabled: boolean;
  interval: AutoUpdateInterval;
  repositories: string[];
  pinnedApps: string[];
  notify: boolean;
}

export interface AutoUpdateConfigPatch {
  enabled?: boolean;
  interval?: string;
  repositories?: string[];
  pinnedApps?: string[];
  pinApp?: {
    id: string;
    pinned: boolean;
  };
  notify?: boolean;
}

export interface CatalogManifest {
  version?: string;
  ipkUrl?: string;
  ipkHash?: {
    sha256?: string;
  };
}

export interface CatalogPackage {
  id: string;
  title?: string;
  repository: string;
  manifestUrl?: string;
  manifest?: CatalogManifest;
}

export interface RepoCacheEntry {
  etag?: string;
  lastModified?: string;
  packages: CatalogPackage[];
  fetchedAt: number;
}

export interface FailureEntry {
  count: number;
  nextRetryAt: number;
  lastError: string;
  remoteVersion: string;
}

export interface AutoUpdateState {
  lastCheckAt: number | null;
  lastRunStatus: string | null;
  repos: Record<string, RepoCacheEntry>;
  failures: Record<string, FailureEntry>;
}

export interface InstalledAppInfo {
  id: string;
  title?: string;
  version?: string;
}

export interface UpdateCandidate {
  id: string;
  title: string;
  installedVersion: string;
  remoteVersion: string;
  pkg: CatalogPackage;
}

export interface UpdatePlan {
  toInstall: UpdateCandidate[];
  skippedPinned: string[];
  skippedForeground: string[];
  skippedBackoff: string[];
}

export function createDefaultConfig(): AutoUpdateConfig {
  return {
    enabled: false,
    interval: '6h',
    repositories: [DEFAULT_REPOSITORY_URL],
    pinnedApps: [],
    notify: true,
  };
}

export function createDefaultState(): AutoUpdateState {
  return {
    lastCheckAt: null,
    lastRunStatus: null,
    repos: {},
    failures: {},
  };
}

export function isHttpUrl(value: string): boolean {
  const parsed = url.parse(value);
  return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host);
}

function isAllowedInterval(value: string): value is AutoUpdateInterval {
  return (ALLOWED_INTERVALS as readonly string[]).includes(value);
}

function dedupeStrings(items: readonly string[]): string[] {
  return Array.from(new Set(items.map((item) => item.trim()).filter(Boolean)));
}

export function sanitizeConfig(raw: unknown, base: AutoUpdateConfig = createDefaultConfig()): AutoUpdateConfig {
  const next: AutoUpdateConfig = {
    enabled: base.enabled,
    interval: base.interval,
    repositories: base.repositories.slice(),
    pinnedApps: base.pinnedApps.slice(),
    notify: base.notify,
  };

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return next;
  }

  const obj = raw as Record<string, unknown>;

  if (typeof obj['enabled'] === 'boolean') next.enabled = obj['enabled'];
  if (typeof obj['interval'] === 'string' && isAllowedInterval(obj['interval'])) next.interval = obj['interval'];
  if (Array.isArray(obj['repositories'])) {
    next.repositories = dedupeStrings(obj['repositories'].filter((r): r is string => typeof r === 'string' && isHttpUrl(r)));
  }
  if (Array.isArray(obj['pinnedApps'])) {
    next.pinnedApps = dedupeStrings(obj['pinnedApps'].filter((id): id is string => typeof id === 'string')).sort();
  }
  if (typeof obj['notify'] === 'boolean') next.notify = obj['notify'];

  return next;
}

export function applyConfigPatch(current: AutoUpdateConfig, patch: AutoUpdateConfigPatch): AutoUpdateConfig {
  const next = sanitizeConfig(patch, current);

  if (patch.pinApp && typeof patch.pinApp.id === 'string' && patch.pinApp.id.trim()) {
    const targetId = patch.pinApp.id.trim();
    const pinned = new Set(next.pinnedApps);
    if (patch.pinApp.pinned) {
      pinned.add(targetId);
    } else {
      pinned.delete(targetId);
    }
    next.pinnedApps = Array.from(pinned).sort();
  }

  return next;
}

export function computeBackoffMs(failureCount: number): number {
  const count = Math.max(1, Math.floor(failureCount));
  return Math.min(BASE_BACKOFF_MS * Math.pow(2, Math.min(count - 1, 10)), MAX_BACKOFF_MS);
}

export function isInBackoff(entry: FailureEntry | undefined, remoteVersion: string, now: number): boolean {
  if (!entry || entry.remoteVersion !== remoteVersion) {
    return false;
  }
  return now < entry.nextRetryAt;
}

export function recordFailure(
  state: AutoUpdateState,
  appId: string,
  remoteVersion: string,
  errorMessage: string,
  now: number,
): FailureEntry {
  const prev = Object.prototype.hasOwnProperty.call(state.failures, appId) ? state.failures[appId] : undefined;
  const count = prev && prev.remoteVersion === remoteVersion ? prev.count + 1 : 1;
  const entry: FailureEntry = {
    count,
    nextRetryAt: now + computeBackoffMs(count),
    lastError: errorMessage,
    remoteVersion,
  };
  // eslint-disable-next-line no-param-reassign
  state.failures[appId] = entry;
  return entry;
}

export function clearFailure(state: AutoUpdateState, appId: string): void {
  // eslint-disable-next-line no-param-reassign
  state.failures = Object.fromEntries(Object.entries(state.failures).filter(([key]) => key !== appId));
}

export function pruneRepoCache(state: AutoUpdateState, configuredRepos: readonly string[]): void {
  const allowed = new Set(configuredRepos);
  // eslint-disable-next-line no-param-reassign
  state.repos = Object.fromEntries(Object.entries(state.repos).filter(([key]) => allowed.has(key)));
}

export function resolvePackageUrl(relOrAbsUrl: string, baseUrl: string): string {
  return url.resolve(baseUrl, relOrAbsUrl);
}

/**
 * Plans which installed apps should be updated, applying:
 * - SemVer 2.0.0 comparison
 * - Pin/skip list
 * - Active foreground app exclusion
 * - Per-app exponential backoff
 * - Deterministic ordering with Homebrew Channel self-update strictly last
 */
export function planUpdates(
  installedApps: readonly InstalledAppInfo[],
  catalogPackages: readonly CatalogPackage[],
  config: AutoUpdateConfig,
  state: AutoUpdateState,
  now: number,
  foregroundAppId: string | null,
  selfPackageId: string,
): UpdatePlan {
  const installedById = new Map<string, InstalledAppInfo>();
  installedApps.forEach((app) => {
    if (app.id) installedById.set(app.id, app);
  });

  const pinnedSet = new Set(config.pinnedApps);
  const failuresById = new Map(Object.entries(state.failures));

  // Deduplicate catalog packages by ID, choosing the highest SemVer version across repos.
  const bestById = new Map<string, { pkg: CatalogPackage; version: string }>();
  catalogPackages.forEach((pkg) => {
    const remoteVer = pkg.manifest?.version;
    if (pkg.id && typeof remoteVer === 'string' && remoteVer.trim()) {
      const existing = bestById.get(pkg.id);
      if (!existing || compareSemver(remoteVer, existing.version) > 0) {
        bestById.set(pkg.id, { pkg, version: remoteVer });
      }
    }
  });

  const toInstall: UpdateCandidate[] = [];
  const skippedPinned: string[] = [];
  const skippedForeground: string[] = [];
  const skippedBackoff: string[] = [];

  bestById.forEach((best, id) => {
    const local = installedById.get(id);
    if (!local || typeof local.version !== 'string' || !isVersionNewer(local.version, best.version)) {
      return;
    }
    if (pinnedSet.has(id)) {
      skippedPinned.push(id);
    } else if (foregroundAppId === id) {
      skippedForeground.push(id);
    } else if (isInBackoff(failuresById.get(id), best.version, now)) {
      skippedBackoff.push(id);
    } else {
      toInstall.push({
        id,
        title: best.pkg.title || local.title || id,
        installedVersion: local.version,
        remoteVersion: best.version,
        pkg: best.pkg,
      });
    }
  });

  // Always schedule Homebrew Channel self-update last so its service restart
  // does not interrupt remaining updates.
  toInstall.sort((a, b) => {
    if (a.id === selfPackageId && b.id !== selfPackageId) return 1;
    if (b.id === selfPackageId && a.id !== selfPackageId) return -1;
    return a.id.localeCompare(b.id);
  });

  return {
    toInstall,
    skippedPinned: skippedPinned.sort(),
    skippedForeground: skippedForeground.sort(),
    skippedBackoff: skippedBackoff.sort(),
  };
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  try {
    await asyncMkdir(path.dirname(filePath), 0o755);
  } catch {
    // Directory already exists or non-fatal; writeFile will surface real errors.
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await asyncWriteFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o644 });
    await asyncRename(tmpPath, filePath);
  } catch (err) {
    await asyncUnlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export async function readAutoUpdateConfig(filePath: string): Promise<AutoUpdateConfig> {
  try {
    const raw = (await asyncReadFile(filePath, { encoding: 'utf-8' })) as string;
    return sanitizeConfig(JSON.parse(raw));
  } catch {
    return createDefaultConfig();
  }
}

export async function writeAutoUpdateConfig(filePath: string, config: AutoUpdateConfig): Promise<void> {
  await atomicWriteJson(filePath, config);
}

export async function readAutoUpdateState(filePath: string): Promise<AutoUpdateState> {
  const fallback = createDefaultState();
  try {
    const raw = (await asyncReadFile(filePath, { encoding: 'utf-8' })) as string;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return fallback;
    }
    const obj = parsed as Record<string, unknown>;
    return {
      lastCheckAt: typeof obj['lastCheckAt'] === 'number' ? obj['lastCheckAt'] : null,
      lastRunStatus: typeof obj['lastRunStatus'] === 'string' ? obj['lastRunStatus'] : null,
      repos:
        obj['repos'] && typeof obj['repos'] === 'object' && !Array.isArray(obj['repos'])
          ? (obj['repos'] as Record<string, RepoCacheEntry>)
          : {},
      failures:
        obj['failures'] && typeof obj['failures'] === 'object' && !Array.isArray(obj['failures'])
          ? (obj['failures'] as Record<string, FailureEntry>)
          : {},
    };
  } catch {
    return fallback;
  }
}

export async function writeAutoUpdateState(filePath: string, state: AutoUpdateState): Promise<void> {
  await atomicWriteJson(filePath, state);
}

export type Fetcher = (requestUrl: string, init?: fetch.RequestInit) => Promise<fetch.Response>;

function normalizeCatalogPackages(rawPackages: unknown, repoUrl: string): CatalogPackage[] {
  if (!Array.isArray(rawPackages)) return [];
  const result: CatalogPackage[] = [];
  rawPackages.forEach((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const rec = item as Record<string, unknown>;
    if (typeof rec['id'] !== 'string' || !rec['id'].trim()) return;
    const entry: CatalogPackage = { id: rec['id'].trim(), repository: repoUrl };
    if (typeof rec['title'] === 'string') entry.title = rec['title'];
    if (typeof rec['manifestUrl'] === 'string') entry.manifestUrl = rec['manifestUrl'];
    if (rec['manifest'] && typeof rec['manifest'] === 'object' && !Array.isArray(rec['manifest'])) {
      entry.manifest = rec['manifest'] as CatalogManifest;
    }
    result.push(entry);
  });
  return result;
}

/**
 * Fetches a repository catalog JSON using ETag / Last-Modified caching.
 */
export async function fetchCatalogWithCache(
  repoUrl: string,
  prevCache: RepoCacheEntry | undefined,
  fetcher: Fetcher,
  now: number,
): Promise<RepoCacheEntry> {
  const headers: Record<string, string> = {};
  if (prevCache?.etag) headers['If-None-Match'] = prevCache.etag;
  if (prevCache?.lastModified) headers['If-Modified-Since'] = prevCache.lastModified;

  const res = await fetcher(repoUrl, { headers, timeout: CATALOG_FETCH_TIMEOUT_MS });
  if (res.status === 304 && prevCache) {
    return { ...prevCache, fetchedAt: now };
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${repoUrl}`);
  }

  const data: unknown = await res.json();
  const packages =
    data && typeof data === 'object' && !Array.isArray(data)
      ? normalizeCatalogPackages((data as Record<string, unknown>)['packages'], repoUrl)
      : [];

  const entry: RepoCacheEntry = { packages, fetchedAt: now };
  const etag = res.headers.get('etag');
  if (etag) entry.etag = etag;
  const lastModified = res.headers.get('last-modified');
  if (lastModified) entry.lastModified = lastModified;
  return entry;
}

export interface ResolvedDownload {
  ipkUrl: string;
  ipkHash: string;
}

/**
 * Resolves the concrete IPK download URL and SHA-256 hash for a catalog package.
 * Handles both inline manifests and relative manifestUrl references cleanly.
 */
export async function resolvePackageDownload(pkg: CatalogPackage, fetcher: Fetcher): Promise<ResolvedDownload> {
  const resolvedManifestUrl = pkg.manifestUrl ? resolvePackageUrl(pkg.manifestUrl, pkg.repository) : pkg.repository;
  if (!isHttpUrl(resolvedManifestUrl)) {
    throw new Error(`Invalid manifest URL for ${pkg.id}: ${resolvedManifestUrl}`);
  }

  let manifest = pkg.manifest;
  if (!manifest?.ipkUrl || !manifest.ipkHash?.sha256) {
    if (!pkg.manifestUrl) {
      throw new Error(`Package ${pkg.id} has neither inline ipkUrl/sha256 nor manifestUrl`);
    }
    const res = await fetcher(resolvedManifestUrl, { timeout: CATALOG_FETCH_TIMEOUT_MS });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching manifest ${resolvedManifestUrl}`);
    }
    manifest = (await res.json()) as CatalogManifest | undefined;
  }

  if (!manifest?.ipkUrl || !manifest.ipkHash?.sha256) {
    throw new Error(`Manifest ${resolvedManifestUrl} is missing ipkUrl or ipkHash.sha256`);
  }

  const resolvedIpkUrl = resolvePackageUrl(manifest.ipkUrl, resolvedManifestUrl);
  if (!isHttpUrl(resolvedIpkUrl)) {
    throw new Error(`Invalid IPK URL for ${pkg.id}: ${resolvedIpkUrl}`);
  }

  return {
    ipkUrl: resolvedIpkUrl,
    ipkHash: manifest.ipkHash.sha256.trim().toLowerCase(),
  };
}
