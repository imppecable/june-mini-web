'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { execFile, exec } = require('child_process');

const EXIT_CODE_UPDATE_RESTART = 75;

// Paths that remote updates must NEVER overwrite or delete on a live worker node.
const PROTECTED_TOP_DIRS = new Set(['data', 'node_modules', '.git']);
const PROTECTED_FILES = new Set(['.env', '.env.local', '.env.production']);
// Paths excluded when comparing local files against GitHub tree (tests/docs don't need to force restarts).
const IGNORE_DIFF_PREFIXES = ['test/', '.github/'];
const IGNORE_DIFF_FILES = new Set(['.gitignore', '.env.example', 'README.md']);

function defaultExecFile(cmd, args, opts) {
    return new Promise((resolve, reject) => {
        execFile(cmd, args, { maxBuffer: 2 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
            if (err) {
                err.stdout = stdout;
                err.stderr = stderr;
                return reject(err);
            }
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

function gitBlobSha1(buf) {
    const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
    return crypto.createHash('sha1').update(header).update(buf).digest('hex');
}

function isProtectedRelPath(relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || clean.includes('..') || clean.startsWith('/')) return true;
    const parts = clean.split('/');
    if (PROTECTED_TOP_DIRS.has(parts[0])) return true;
    if (parts.length === 1 && PROTECTED_FILES.has(parts[0])) return true;
    return false;
}

function isIgnoredForDiff(relPath) {
    if (isProtectedRelPath(relPath)) return true;
    if (IGNORE_DIFF_FILES.has(relPath)) return true;
    return IGNORE_DIFF_PREFIXES.some((p) => relPath.startsWith(p));
}

// Pure-Node POSIX ustar / PAX / GNU LongLink tar reader (zero external binaries needed).
function extractTarEntries(tarBuf) {
    const entries = [];
    let offset = 0;
    let nextPaxPath = null;
    let nextGnuLongPath = null;

    while (offset + 512 <= tarBuf.length) {
        const header = tarBuf.subarray(offset, offset + 512);
        offset += 512;

        // Two consecutive zero blocks mark end-of-archive.
        let allZero = true;
        for (let i = 0; i < 512; i++) {
            if (header[i] !== 0) { allZero = false; break; }
        }
        if (allZero) break;

        const nameRaw = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
        const prefixRaw = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
        const sizeStr = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
        const size = parseInt(sizeStr || '0', 8) || 0;
        const typeFlag = String.fromCharCode(header[156] || 0);

        const dataStart = offset;
        const dataEnd = Math.min(offset + size, tarBuf.length);
        const content = tarBuf.subarray(dataStart, dataEnd);
        offset += Math.ceil(size / 512) * 512;

        if (typeFlag === 'x') {
            // Parse PAX extended header records: "<len> <key>=<value>\n"
            const txt = content.toString('utf8');
            let p = 0;
            while (p < txt.length) {
                const sp = txt.indexOf(' ', p);
                if (sp < 0) break;
                const recLen = parseInt(txt.slice(p, sp), 10);
                if (!recLen || recLen <= 0) break;
                const rec = txt.slice(sp + 1, p + recLen).replace(/\n$/, '');
                const eq = rec.indexOf('=');
                if (eq > 0 && rec.slice(0, eq) === 'path') {
                    nextPaxPath = rec.slice(eq + 1);
                }
                p += recLen;
            }
            continue;
        }
        if (typeFlag === 'L') {
            nextGnuLongPath = content.toString('utf8').replace(/\0.*$/, '');
            continue;
        }
        if (typeFlag === 'g') {
            continue;
        }

        const fullPath = nextPaxPath || nextGnuLongPath || (prefixRaw ? `${prefixRaw}/${nameRaw}` : nameRaw);
        nextPaxPath = null;
        nextGnuLongPath = null;

        if (typeFlag === '0' || typeFlag === '\0') {
            entries.push({ path: fullPath, content: Buffer.from(content) });
        }
    }
    return entries;
}

function createUpdater({
    config,
    rootDir = path.resolve(__dirname, '..'),
    execFileImpl = defaultExecFile,
    fetchImpl = null,
    onBeforeRestart = null,
    onExit = null,
    log = console.log,
}) {
    const doFetch = (...args) => (fetchImpl || global.fetch)(...args);
    const stateFile = path.join(config.dataDir || path.join(rootDir, 'data'), '.update-state.json');

    let appVersion = '1.0.0';
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
        if (pkg?.version) appVersion = String(pkg.version);
    } catch (_) {}

    let inProgress = false;
    let cachedVersion = null;
    let lastCheckedAt = 0;
    let lastCommitEtag = '';
    let lastRemoteCommitCache = null;

    function readSavedState() {
        try {
            if (fs.existsSync(stateFile)) {
                return JSON.parse(fs.readFileSync(stateFile, 'utf8')) || null;
            }
        } catch (_) {}
        return null;
    }

    function writeSavedState(data) {
        try {
            fs.mkdirSync(path.dirname(stateFile), { recursive: true });
            fs.writeFileSync(stateFile, JSON.stringify(data, null, 2));
        } catch (_) {}
    }

    async function git(args, timeoutMs = 20000) {
        const { stdout } = await execFileImpl('git', args, { cwd: rootDir, timeout: timeoutMs });
        return stdout.trim();
    }

    function hasGitDir() {
        try {
            return fs.existsSync(path.join(rootDir, '.git'));
        } catch (_) {
            return false;
        }
    }

    function githubHeaders(extra = {}) {
        const h = {
            'User-Agent': 'june-mini-web-updater/1.0',
            Accept: 'application/vnd.github+json',
            ...extra,
        };
        if (config.githubToken) {
            h.Authorization = `Bearer ${config.githubToken}`;
        }
        return h;
    }

    function getRepoAndBranch(localBranch) {
        const repo = String(config.updateRepo || 'imppecable/june-mini-web').trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
        const branch = (config.updateBranch && config.updateBranch !== 'auto')
            ? config.updateBranch
            : (localBranch && localBranch !== 'HEAD' ? localBranch : 'main');
        return { repo, branch };
    }

    async function readLocalVersion() {
        const saved = readSavedState();
        const base = {
            appVersion,
            gitAvailable: hasGitDir(),
            mode: hasGitDir() ? 'git' : 'github',
            branch: (config.updateBranch && config.updateBranch !== 'auto')
                ? config.updateBranch
                : (saved?.branch || 'main'),
            commit: saved?.commitSha || '',
            shortCommit: saved?.shortCommit || (saved?.commitSha ? saved.commitSha.slice(0, 7) : ''),
            commitMessage: saved?.commitMessage || '',
            commitDate: saved?.updatedAt || '',
        };

        if (!base.gitAvailable) {
            cachedVersion = base;
            return base;
        }

        try {
            const [commit, shortCommit, branchRaw, commitMessage, commitDate] = await Promise.all([
                git(['rev-parse', 'HEAD'], 5000).catch(() => ''),
                git(['rev-parse', '--short', 'HEAD'], 5000).catch(() => ''),
                git(['rev-parse', '--abbrev-ref', 'HEAD'], 5000).catch(() => ''),
                git(['log', '-1', '--pretty=%s'], 5000).catch(() => ''),
                git(['log', '-1', '--pretty=%cI'], 5000).catch(() => ''),
            ]);
            if (!commit) {
                // .git directory exists but git binary isn't installed — seamlessly fall back to GitHub API mode!
                cachedVersion = { ...base, gitAvailable: false, mode: 'github' };
                return cachedVersion;
            }
            const branch = (config.updateBranch && config.updateBranch !== 'auto')
                ? config.updateBranch
                : (branchRaw && branchRaw !== 'HEAD' ? branchRaw : 'main');
            cachedVersion = {
                ...base,
                mode: 'git',
                branch,
                commit,
                shortCommit,
                commitMessage,
                commitDate,
            };
            return cachedVersion;
        } catch (_) {
            cachedVersion = { ...base, gitAvailable: false, mode: 'github' };
            return cachedVersion;
        }
    }

    function getVersionSync() {
        if (cachedVersion) return cachedVersion;
        readLocalVersion().catch(() => {});
        const saved = readSavedState();
        return {
            appVersion,
            gitAvailable: hasGitDir(),
            mode: hasGitDir() ? 'git' : 'github',
            branch: saved?.branch || (config.updateBranch !== 'auto' ? config.updateBranch : 'main'),
            commit: saved?.commitSha || '',
            shortCommit: saved?.shortCommit || '',
            commitMessage: saved?.commitMessage || '',
            commitDate: saved?.updatedAt || '',
        };
    }

    readLocalVersion().catch(() => {});

    // ─── Mode A: Native Git Check ────────────────────────────────────────────
    async function checkViaGit(local) {
        const remote = config.updateRemote || 'origin';
        const branch = local.branch || 'main';
        await git(['fetch', '--quiet', remote, branch], 25000);

        const remoteRef = `${remote}/${branch}`;
        const [remoteSha, shortRemote, behindRaw] = await Promise.all([
            git(['rev-parse', remoteRef], 5000).catch(() => ''),
            git(['rev-parse', '--short', remoteRef], 5000).catch(() => ''),
            git(['rev-list', '--count', `HEAD..${remoteRef}`], 5000).catch(() => '0'),
        ]);
        const behindCount = Math.max(0, parseInt(behindRaw, 10) || 0);
        const hasUpdate = Boolean(remoteSha && local.commit && remoteSha !== local.commit && behindCount > 0);

        if (!hasUpdate) {
            return {
                ok: true,
                supported: true,
                mode: 'git',
                hasUpdate: false,
                upToDate: true,
                status: 'up_to_date',
                nodeId: config.nodeId,
                appVersion: local.appVersion,
                branch,
                currentCommit: local.shortCommit,
                latestCommit: shortRemote || local.shortCommit,
                latestSha: remoteSha || local.commit,
                behindCount: 0,
                commits: [],
                depsChanged: false,
                checkedAt: lastCheckedAt,
                message: `No updates available — already running latest commit (${local.shortCommit || local.appVersion}).`,
            };
        }

        const [logRaw, diffRaw] = await Promise.all([
            git(['log', '--oneline', '-n', '10', `HEAD..${remoteRef}`], 5000).catch(() => ''),
            git(['diff', '--name-only', `HEAD..${remoteRef}`], 5000).catch(() => ''),
        ]);
        const commits = logRaw ? logRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
        const changedFiles = diffRaw ? diffRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
        const depsChanged = changedFiles.some((f) => f === 'package.json' || f === 'package-lock.json');

        return {
            ok: true,
            supported: true,
            mode: 'git',
            hasUpdate: true,
            upToDate: false,
            status: 'update_available',
            nodeId: config.nodeId,
            appVersion: local.appVersion,
            branch,
            currentCommit: local.shortCommit,
            latestCommit: shortRemote,
            latestSha: remoteSha,
            behindCount,
            commits,
            depsChanged,
            checkedAt: lastCheckedAt,
            message: `Update available: ${behindCount} new commit${behindCount === 1 ? '' : 's'} (${local.shortCommit} → ${shortRemote}).`,
        };
    }

    // ─── Mode B: Pure-HTTPS GitHub API Check (NO .git or git binary needed!) ─
    async function fetchRemoteHeadCommit(repo, branch) {
        const headers = githubHeaders(lastCommitEtag ? { 'If-None-Match': lastCommitEtag } : {});
        const r = await doFetch(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, {
            method: 'GET',
            headers,
            signal: AbortSignal.timeout(20000),
        });
        if (r.status === 304 && lastRemoteCommitCache) {
            return lastRemoteCommitCache;
        }
        if (!r.ok) {
            const errTxt = await r.text().catch(() => '');
            const rem = r.headers?.get?.('x-ratelimit-remaining');
            const rateHint = (r.status === 403 || r.status === 429) && rem === '0'
                ? ' (GitHub API rate limit reached — set GITHUB_TOKEN in .env to raise limit to 5000/hr)'
                : '';
            throw new Error(`GitHub API HTTP ${r.status}${rateHint}${errTxt ? `: ${errTxt.slice(0, 140)}` : ''}`);
        }
        const etag = r.headers?.get?.('etag');
        if (etag) lastCommitEtag = etag;
        const data = await r.json();
        const sha = String(data?.sha || '').trim();
        if (!sha) throw new Error('GitHub API returned empty commit SHA');
        const info = {
            sha,
            shortSha: sha.slice(0, 7),
            treeSha: String(data?.commit?.tree?.sha || '').trim(),
            message: String(data?.commit?.message || '').split(/\r?\n/)[0].trim(),
            date: String(data?.commit?.committer?.date || data?.commit?.author?.date || '').trim(),
        };
        lastRemoteCommitCache = info;
        return info;
    }

    async function diffLocalAgainstGitHubTree(repo, treeSha) {
        const r = await doFetch(`https://api.github.com/repos/${repo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`, {
            method: 'GET',
            headers: githubHeaders(),
            signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) {
            throw new Error(`GitHub tree API HTTP ${r.status}`);
        }
        const data = await r.json();
        const blobs = (data?.tree || []).filter((e) => e && e.type === 'blob' && e.path && e.sha && !isIgnoredForDiff(e.path));
        const changedFiles = [];

        for (const b of blobs) {
            const localPath = path.join(rootDir, b.path);
            if (!fs.existsSync(localPath)) {
                changedFiles.push(b.path);
                continue;
            }
            try {
                const raw = fs.readFileSync(localPath);
                if (gitBlobSha1(raw) === b.sha) continue;
                // Handle CRLF zip extraction gracefully so Windows-zipped uploads don't false-trigger updates.
                if (raw.includes(0x0d)) {
                    const lfOnly = Buffer.from(raw.toString('binary').replace(/\r\n/g, '\n'), 'binary');
                    if (gitBlobSha1(lfOnly) === b.sha) continue;
                }
                changedFiles.push(b.path);
            } catch (_) {
                changedFiles.push(b.path);
            }
        }
        return changedFiles;
    }

    async function checkViaGitHub(local) {
        const { repo, branch } = getRepoAndBranch(local.branch);
        if (!repo || !repo.includes('/')) {
            return {
                ok: false,
                supported: false,
                mode: 'github',
                hasUpdate: false,
                upToDate: false,
                status: 'unsupported',
                nodeId: config.nodeId,
                checkedAt: lastCheckedAt,
                message: 'UPDATE_REPO is not configured (expected "owner/repo").',
            };
        }

        const remote = await fetchRemoteHeadCommit(repo, branch);

        // Fast path: saved commit SHA already matches remote HEAD!
        if (local.commit && local.commit === remote.sha) {
            return {
                ok: true,
                supported: true,
                mode: 'github',
                hasUpdate: false,
                upToDate: true,
                status: 'up_to_date',
                nodeId: config.nodeId,
                appVersion: local.appVersion,
                repo,
                branch,
                currentCommit: remote.shortSha,
                latestCommit: remote.shortSha,
                latestSha: remote.sha,
                behindCount: 0,
                commits: [],
                depsChanged: false,
                checkedAt: lastCheckedAt,
                message: `No updates available — already running latest commit (${remote.shortSha}).`,
            };
        }

        // If we have a previous saved commit SHA, compare via GitHub Compare API for exact commit log.
        if (local.commit) {
            try {
                const cr = await doFetch(`https://api.github.com/repos/${repo}/compare/${encodeURIComponent(local.commit)}...${encodeURIComponent(remote.sha)}`, {
                    method: 'GET',
                    headers: githubHeaders(),
                    signal: AbortSignal.timeout(20000),
                });
                if (cr.ok) {
                    const cmp = await cr.json();
                    const ahead = Number(cmp?.ahead_by) || 0;
                    if (cmp?.status === 'identical' || cmp?.status === 'behind' || ahead <= 0) {
                        return {
                            ok: true,
                            supported: true,
                            mode: 'github',
                            hasUpdate: false,
                            upToDate: true,
                            status: 'up_to_date',
                            nodeId: config.nodeId,
                            appVersion: local.appVersion,
                            repo,
                            branch,
                            currentCommit: local.shortCommit || local.commit.slice(0, 7),
                            latestCommit: remote.shortSha,
                            latestSha: remote.sha,
                            behindCount: 0,
                            commits: [],
                            depsChanged: false,
                            checkedAt: lastCheckedAt,
                            message: `No updates available — already running latest commit (${local.shortCommit || remote.shortSha}).`,
                        };
                    }
                    const commits = (cmp?.commits || []).slice(-10).reverse().map((c) => {
                        const s = String(c?.sha || '').slice(0, 7);
                        const m = String(c?.commit?.message || '').split(/\r?\n/)[0].trim();
                        return `${s} ${m}`.trim();
                    });
                    const files = (cmp?.files || []).map((f) => String(f?.filename || ''));
                    const depsChanged = files.some((f) => f === 'package.json' || f === 'package-lock.json');
                    return {
                        ok: true,
                        supported: true,
                        mode: 'github',
                        hasUpdate: true,
                        upToDate: false,
                        status: 'update_available',
                        nodeId: config.nodeId,
                        appVersion: local.appVersion,
                        repo,
                        branch,
                        currentCommit: local.shortCommit || local.commit.slice(0, 7),
                        latestCommit: remote.shortSha,
                        latestSha: remote.sha,
                        behindCount: ahead,
                        commits,
                        depsChanged,
                        checkedAt: lastCheckedAt,
                        message: `Update available: ${ahead} new commit${ahead === 1 ? '' : 's'} (${local.shortCommit || 'local'} → ${remote.shortSha}).`,
                    };
                }
            } catch (_) {}
        }

        // First-boot Pterodactyl zip deploy (no .git and no .update-state.json yet):
        // Compare actual local files against GitHub's exact git blob SHA-1 tree!
        if (remote.treeSha) {
            const changedFiles = await diffLocalAgainstGitHubTree(repo, remote.treeSha);
            if (changedFiles.length === 0) {
                // Every local file already matches GitHub HEAD — persist marker so future checks take 1 call!
                writeSavedState({
                    repo,
                    branch,
                    commitSha: remote.sha,
                    shortCommit: remote.shortSha,
                    commitMessage: remote.message,
                    updatedAt: new Date().toISOString(),
                });
                await readLocalVersion();
                return {
                    ok: true,
                    supported: true,
                    mode: 'github',
                    hasUpdate: false,
                    upToDate: true,
                    status: 'up_to_date',
                    nodeId: config.nodeId,
                    appVersion: local.appVersion,
                    repo,
                    branch,
                    currentCommit: remote.shortSha,
                    latestCommit: remote.shortSha,
                    latestSha: remote.sha,
                    behindCount: 0,
                    commits: [],
                    depsChanged: false,
                    checkedAt: lastCheckedAt,
                    message: `No updates available — all files already match latest commit (${remote.shortSha}).`,
                };
            }

            const depsChanged = changedFiles.some((f) => f === 'package.json' || f === 'package-lock.json');
            return {
                ok: true,
                supported: true,
                mode: 'github',
                hasUpdate: true,
                upToDate: false,
                status: 'update_available',
                nodeId: config.nodeId,
                appVersion: local.appVersion,
                repo,
                branch,
                currentCommit: local.shortCommit || local.appVersion,
                latestCommit: remote.shortSha,
                latestSha: remote.sha,
                behindCount: 1,
                changedFilesCount: changedFiles.length,
                commits: [`${remote.shortSha} ${remote.message}`.trim()],
                depsChanged,
                checkedAt: lastCheckedAt,
                message: `Update available: ${changedFiles.length} file${changedFiles.length === 1 ? '' : 's'} behind latest commit (${remote.shortSha}).`,
            };
        }

        // Fallback if treeSha wasn't present in payload
        return {
            ok: true,
            supported: true,
            mode: 'github',
            hasUpdate: true,
            upToDate: false,
            status: 'update_available',
            nodeId: config.nodeId,
            appVersion: local.appVersion,
            repo,
            branch,
            currentCommit: local.shortCommit || local.appVersion,
            latestCommit: remote.shortSha,
            latestSha: remote.sha,
            behindCount: 1,
            commits: [`${remote.shortSha} ${remote.message}`.trim()],
            depsChanged: true,
            checkedAt: lastCheckedAt,
            message: `Update available (${remote.shortSha}).`,
        };
    }

    async function checkForUpdates() {
        const local = await readLocalVersion();
        lastCheckedAt = Date.now();
        try {
            if (local.gitAvailable && local.mode === 'git') {
                return await checkViaGit(local);
            }
            return await checkViaGitHub(local);
        } catch (err) {
            return {
                ok: false,
                supported: true,
                mode: local.mode,
                hasUpdate: false,
                upToDate: false,
                status: 'fetch_failed',
                nodeId: config.nodeId,
                branch: local.branch,
                currentCommit: local.shortCommit || local.appVersion,
                latestCommit: local.shortCommit || local.appVersion,
                behindCount: 0,
                commits: [],
                checkedAt: lastCheckedAt,
                error: (err?.stderr || err?.message || 'Update check failed').trim().slice(0, 260),
                message: `Could not check updates on ${config.nodeId}: ${(err?.message || 'network error').slice(0, 140)}`,
            };
        }
    }

    async function downloadAndExtractGitHubTarball(repo, refSha) {
        const tarUrl = `https://codeload.github.com/${repo}/tar.gz/${encodeURIComponent(refSha)}`;
        const headers = { 'User-Agent': 'june-mini-web-updater/1.0' };
        if (config.githubToken) headers.Authorization = `Bearer ${config.githubToken}`;

        const r = await doFetch(tarUrl, {
            method: 'GET',
            headers,
            redirect: 'follow',
            signal: AbortSignal.timeout(60000),
        });
        if (!r.ok) {
            throw new Error(`Tarball download failed (HTTP ${r.status})`);
        }
        const gzBuf = Buffer.from(await r.arrayBuffer());
        const tarBuf = zlib.gunzipSync(gzBuf);
        const entries = extractTarEntries(tarBuf);
        if (!entries.length) {
            throw new Error('Downloaded update archive was empty');
        }

        const resolvedRoot = path.resolve(rootDir);
        let written = 0;
        for (const entry of entries) {
            const norm = String(entry.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
            const slash = norm.indexOf('/');
            if (slash < 0) continue;
            const rel = norm.slice(slash + 1);
            if (!rel || isProtectedRelPath(rel)) continue;

            const dest = path.resolve(resolvedRoot, rel);
            if (!dest.startsWith(resolvedRoot + path.sep)) continue;

            fs.mkdirSync(path.dirname(dest), { recursive: true });
            const tmp = `${dest}.upd-${process.pid}-${Date.now()}`;
            fs.writeFileSync(tmp, entry.content);
            fs.renameSync(tmp, dest);
            written++;
        }
        return written;
    }

    function scheduleCleanRestart() {
        const delayMs = 700;
        const t = setTimeout(async () => {
            log(`[updater] Flushing all sessions & SQLite stores before restarting ${config.nodeId}...`);
            try {
                if (typeof onBeforeRestart === 'function') {
                    await Promise.race([
                        Promise.resolve(onBeforeRestart()),
                        new Promise((r) => setTimeout(r, 8000)),
                    ]);
                }
            } catch (err) {
                log(`[updater] Graceful stop warning: ${err?.message || err}`);
            }

            if (config.updateRestartCmd) {
                log(`[updater] Running custom restart command: ${config.updateRestartCmd}`);
                exec(config.updateRestartCmd, { cwd: rootDir }, (err) => {
                    if (err) log(`[updater] Restart command error: ${err.message}`);
                });
                return;
            }

            const code = Number.isFinite(Number(config.updateExitCode))
                ? Number(config.updateExitCode)
                : (process.env.JUNE_CHILD_WORKER === '1' ? EXIT_CODE_UPDATE_RESTART : 1);
            log(`[updater] Exiting process (code ${code}) so supervisor restarts ${config.nodeId} onto updated code.`);
            if (typeof onExit === 'function') {
                onExit(code);
            } else {
                process.exit(code);
            }
        }, delayMs);
        t.unref?.();
    }

    async function applyUpdate({ scheduleRestart = true } = {}) {
        if (inProgress) {
            return {
                ok: true,
                supported: true,
                hasUpdate: false,
                updated: false,
                restarted: false,
                status: 'in_progress',
                nodeId: config.nodeId,
                message: 'An update is already in progress on this node.',
            };
        }
        inProgress = true;
        try {
            const check = await checkForUpdates();
            if (!check.ok) {
                return { ...check, updated: false, restarted: false };
            }
            if (!check.supported || !check.hasUpdate) {
                // Critical guarantee: NEVER restart when no updates exist!
                return {
                    ...check,
                    updated: false,
                    restarted: false,
                };
            }

            const fromCommit = check.currentCommit;
            let toCommit = check.latestCommit;

            if (check.mode === 'git') {
                const remote = config.updateRemote || 'origin';
                const branch = check.branch || 'main';
                const remoteRef = `${remote}/${branch}`;
                log(`[updater] Applying git update on ${config.nodeId}: ${fromCommit} → ${check.latestCommit} (${check.behindCount} commit(s))...`);
                try {
                    await git(['pull', '--ff-only', remote, branch], 30000);
                } catch (_) {
                    await git(['reset', '--hard', remoteRef], 30000);
                }
            } else {
                const { repo, branch } = getRepoAndBranch(check.branch);
                const refSha = check.latestSha || check.latestCommit || branch;
                log(`[updater] Applying GitHub tarball update on ${config.nodeId} (${repo}@${check.latestCommit})...`);
                const written = await downloadAndExtractGitHubTarball(repo, refSha);
                log(`[updater] Extracted ${written} updated file(s) onto ${config.nodeId} (data/ & .env untouched).`);
                writeSavedState({
                    repo,
                    branch,
                    commitSha: check.latestSha || refSha,
                    shortCommit: check.latestCommit,
                    commitMessage: (check.commits?.[0] || '').slice(0, 140),
                    updatedAt: new Date().toISOString(),
                });
            }

            let npmInstalled = false;
            if (check.depsChanged) {
                log(`[updater] package.json changed — running npm install --omit=dev...`);
                const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
                await execFileImpl(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
                    cwd: rootDir,
                    timeout: 120000,
                });
                npmInstalled = true;
            }

            const updatedLocal = await readLocalVersion();
            toCommit = updatedLocal.shortCommit || check.latestCommit;

            if (scheduleRestart) {
                scheduleCleanRestart();
            }

            return {
                ok: true,
                supported: true,
                mode: check.mode,
                hasUpdate: true,
                updated: true,
                restarted: Boolean(scheduleRestart),
                status: 'updating',
                nodeId: config.nodeId,
                branch: check.branch,
                fromCommit,
                toCommit,
                currentCommit: toCommit,
                latestCommit: toCommit,
                behindCount: check.behindCount,
                commits: check.commits,
                npmInstalled,
                message: `Updated ${fromCommit} → ${toCommit}. Restarting node cleanly once...`,
            };
        } catch (err) {
            return {
                ok: false,
                supported: true,
                hasUpdate: false,
                updated: false,
                restarted: false,
                status: 'update_failed',
                nodeId: config.nodeId,
                error: (err?.stderr || err?.message || 'Update failed').trim().slice(0, 300),
                message: `Update failed on ${config.nodeId}: ${(err?.message || 'unknown error').slice(0, 180)}`,
            };
        } finally {
            inProgress = false;
        }
    }

    return {
        readLocalVersion,
        getVersionSync,
        getLastCheckedAt: () => lastCheckedAt,
        checkForUpdates,
        applyUpdate,
    };
}

module.exports = { createUpdater, extractTarEntries, gitBlobSha1, EXIT_CODE_UPDATE_RESTART };
