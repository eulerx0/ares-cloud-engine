'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const util = require('util');
const axios = require('axios');

const execFilePromise = util.promisify(execFile);
const TEMP_DIR = '/tmp/ares_work';
const PY_SCRIPT = path.join(__dirname, 'tg_mtproto_upload.py');

function findPythonBin() {
    const candidates = ['/tmp/tg-mtproto-venv/bin/python', '/tmp/tools-bin/tg-venv/bin/python', 'python3'];
    for (const c of candidates) {
        if (c === 'python3' || fs.existsSync(c)) return c;
    }
    return 'python3';
}

function parseSelectFiles(spec, maxCount) {
    if (!spec) return null;
    if (Array.isArray(spec)) {
        const nums = spec.map(n => Number(n)).filter(n => Number.isInteger(n) && n >= 1 && (!maxCount || n <= maxCount));
        return nums.length ? Array.from(new Set(nums)).sort((a, b) => a - b) : null;
    }
    const str = String(spec).trim();
    if (!str || str.toLowerCase() === 'all') return null;

    const chosen = new Set();
    for (const part of str.split(',')) {
        const tok = part.trim();
        const m = tok.match(/^(\d+)\s*-\s*(\d+)$/);
        if (m) {
            const a = Math.max(1, Number(m[1]));
            const b = Math.min(maxCount || Number(m[2]), Number(m[2]));
            for (let i = a; i <= b; i++) chosen.add(i);
        } else if (/^\d+$/.test(tok)) {
            const n = Number(tok);
            if (n >= 1 && (!maxCount || n <= maxCount)) chosen.add(n);
        }
    }
    return chosen.size ? Array.from(chosen).sort((a, b) => a - b) : null;
}

function findMatchingFilesRecursive(rootDir, out = []) {
    if (!fs.existsSync(rootDir)) return out;
    for (const ent of fs.readdirSync(rootDir, { withFileTypes: true })) {
        const full = path.join(rootDir, ent.name);
        if (ent.isDirectory()) {
            findMatchingFilesRecursive(full, out);
        } else if (ent.isFile() && !ent.name.endsWith('.aria2')) {
            out.push({ path: full, name: ent.name, relPath: path.relative(rootDir, full), size: fs.statSync(full).size });
        }
    }
    return out;
}

async function runAria2Download(args, onProgressLine) {
    return new Promise((resolve, reject) => {
        const proc = spawn('aria2c', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let tailErr = '';
        let buf = '';

        const handleData = (chunk) => {
            const text = chunk.toString();
            tailErr = (tailErr + text).slice(-3000);
            buf += text;
            const lines = buf.split(/\r?\n/);
            buf = lines.pop() || '';
            for (const line of lines) {
                if (typeof onProgressLine === 'function') onProgressLine(line);
            }
        };

        proc.stdout.on('data', handleData);
        proc.stderr.on('data', handleData);
        proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`aria2c exited ${code}: ${tailErr.slice(-500)}`));
        });
        proc.on('error', reject);
    });
}

async function processTorrentToTgCloud(job, localInPath, onProgress) {
    if (!process.env.TG_API_ID || !process.env.TG_API_HASH || !process.env.TG_BOT_TOKEN || !process.env.TG_STORAGE_CHANNEL_ID) {
        throw new Error('Missing TG_API_ID / TG_API_HASH / TG_BOT_TOKEN / TG_STORAGE_CHANNEL_ID secrets in cloud runner.');
    }

    const workDir = path.join(TEMP_DIR, `tgc_${job.id}`);
    const dlDir = path.join(workDir, 'dl');
    const outReportPath = path.join(TEMP_DIR, `tgcloud_res_${job.id}.json`);
    fs.mkdirSync(dlDir, { recursive: true });

    const pyBin = findPythonBin();

    try {
        let torrentPath = null;
        let downloadSource = null;

        if (localInPath && fs.existsSync(localInPath)) {
            torrentPath = localInPath;
            downloadSource = localInPath;
        } else if (job.url) {
            const u = String(job.url).trim();
            if (/^magnet:/i.test(u)) {
                downloadSource = u;
            } else if (/\.torrent(\?.*)?$/i.test(u) || job.isTorrentUrl) {
                if (typeof onProgress === 'function') {
                    await onProgress({ stage: '🌐 Fetching .torrent metadata in cloud...', percent: 12 });
                }
                const fetched = path.join(workDir, 'source.torrent');
                const res = await axios.get(u, {
                    responseType: 'arraybuffer',
                    timeout: 30000,
                    headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36' }
                });
                fs.writeFileSync(fetched, Buffer.from(res.data));
                torrentPath = fetched;
                downloadSource = fetched;
            } else {
                downloadSource = u;
            }
        } else {
            throw new Error('No torrent file or URL supplied.');
        }

        let targetDir = String(job.targetDir || '').trim();
        let expectedFiles = null;
        let selectedIndices = null;

        if (torrentPath) {
            const { stdout: inspOut } = await execFilePromise(pyBin, [PY_SCRIPT, 'inspect', torrentPath], { timeout: 30000 });
            const info = JSON.parse(inspOut);
            if (!targetDir) {
                targetDir = info.torrentName.replace(/[/\\?%*:|"<>]/g, '_').slice(0, 80);
            }
            selectedIndices = parseSelectFiles(job.selectFiles, info.files.length);
            expectedFiles = selectedIndices
                ? info.files.filter(f => selectedIndices.includes(f.index))
                : info.files;

            if (expectedFiles.length === 0) {
                throw new Error('No matching files selected from torrent.');
            }
        } else if (!targetDir) {
            targetDir = 'Cloud Downloads';
        }

        const ariaArgs = [
            '--dir=' + dlDir,
            '--file-allocation=none',
            '--seed-time=0',
            '--enable-dht=true',
            '--enable-peer-exchange=true',
            '--bt-enable-lpd=true',
            '--bt-max-peers=100',
            '--max-connection-per-server=16',
            '--split=16',
            '--min-split-size=4M',
            '--summary-interval=3',
            '--console-log-level=notice',
            '--bt-stop-timeout=180',
            '--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36'
        ];

        if (selectedIndices && selectedIndices.length > 0) {
            ariaArgs.push(`--select-file=${selectedIndices.join(',')}`);
        } else if (job.selectFiles && typeof job.selectFiles === 'string') {
            ariaArgs.push(`--select-file=${job.selectFiles}`);
        }
        ariaArgs.push(downloadSource);

        const totalTargetBytes = expectedFiles ? expectedFiles.reduce((s, f) => s + f.size, 0) : 0;
        const sizeHint = totalTargetBytes ? ` (${(totalTargetBytes / (1024 * 1024 * 1024)).toFixed(2)} GiB)` : '';

        if (typeof onProgress === 'function') {
            await onProgress({
                stage: `🧲 Cloud aria2c downloading ${expectedFiles ? expectedFiles.length + ' files' : 'media'}${sizeHint}...`,
                percent: 15
            });
        }

        const tDlStart = Date.now();
        let lastDlEmit = 0;
        await runAria2Download(ariaArgs, (line) => {
            const now = Date.now();
            if (now - lastDlEmit < 2500) return;
            const m = line.match(/\((\d+)%\).*?DL:([0-9.]+[A-Za-z]+)(?:.*?ETA:([^\]]+))?/);
            if (m && typeof onProgress === 'function') {
                lastDlEmit = now;
                const dlPct = Number(m[1]);
                const speed = m[2];
                const eta = m[3] ? ` • ETA ${m[3]}` : '';
                const overallPct = Math.min(52, 15 + Math.round(dlPct * 0.37));
                onProgress({
                    stage: `🧲 Cloud Download: ${dlPct}% (${speed}/s${eta})`,
                    percent: overallPct,
                    speed: `${speed}/s`
                }).catch(() => {});
            }
        });
        const downloadSec = Number(((Date.now() - tDlStart) / 1000).toFixed(2));

        // Strictly collect only expected selected files (ignore any BitTorrent boundary piece stubs!)
        let filesToUpload = [];
        if (expectedFiles) {
            for (const exp of expectedFiles) {
                const candidate = path.join(dlDir, exp.relPath);
                if (!fs.existsSync(candidate)) {
                    throw new Error(`Expected file missing after aria2c download: ${exp.relPath}`);
                }
                const actualSize = fs.statSync(candidate).size;
                if (actualSize < exp.size) {
                    throw new Error(`Incomplete download for ${exp.name}: ${actualSize}/${exp.size} bytes`);
                }
                filesToUpload.push({
                    localPath: candidate,
                    filename: exp.name,
                    size: actualSize,
                    deleteAfterUpload: true
                });
            }
        } else {
            const diskFiles = findMatchingFilesRecursive(dlDir).sort((a, b) => a.name.localeCompare(b.name));
            if (diskFiles.length === 0) throw new Error('No files downloaded by aria2c.');
            filesToUpload = diskFiles.map(f => ({
                localPath: f.path,
                filename: f.name,
                size: f.size,
                deleteAfterUpload: true
            }));
        }

        const downloadedBytes = filesToUpload.reduce((s, f) => s + f.size, 0);
        const downloadMbps = Number((((downloadedBytes * 8) / Math.max(0.1, downloadSec)) / 1e6).toFixed(2));
        const downloadMBs = Number(((downloadedBytes / (1024 * 1024)) / Math.max(0.1, downloadSec)).toFixed(2));

        if (typeof onProgress === 'function') {
            await onProgress({
                stage: `🚀 Download finished in ${downloadSec}s (${downloadMBs} MB/s). Starting direct Telegram MTProto upload...`,
                percent: 54,
                speed: `${downloadMBs} MB/s`
            });
        }

        const manifestPath = path.join(workDir, 'upload_manifest.json');
        fs.writeFileSync(manifestPath, JSON.stringify({ targetDir, files: filesToUpload }, null, 2), 'utf8');

        const tUpStart = Date.now();
        const uploadedRecords = await new Promise((resolve, reject) => {
            const py = spawn(pyBin, [PY_SCRIPT, 'upload', manifestPath], { stdio: ['ignore', 'pipe', 'pipe'] });
            let outBuf = '';
            let errBuf = '';
            let completeFiles = null;

            py.stdout.on('data', (chunk) => {
                outBuf += chunk.toString();
                const lines = outBuf.split(/\r?\n/);
                outBuf = lines.pop() || '';
                for (const raw of lines) {
                    const trimmed = raw.trim();
                    if (!trimmed) continue;
                    try {
                        const evt = JSON.parse(trimmed);
                        if (evt.type === 'progress' && typeof onProgress === 'function') {
                            const overallPct = Math.min(
                                97,
                                55 + Math.round((((evt.fileIndex - 1) + (evt.percent / 100)) / evt.totalFiles) * 42)
                            );
                            onProgress({
                                stage: `📤 Direct Telegram [${evt.fileIndex}/${evt.totalFiles}] ${evt.percent}% (${evt.speedMBs} MB/s)`,
                                percent: overallPct,
                                speed: `${evt.speedMBs} MB/s`
                            }).catch(() => {});
                        } else if (evt.type === 'complete') {
                            completeFiles = evt.files;
                        }
                    } catch (_) {}
                }
            });

            py.stderr.on('data', (d) => { errBuf = (errBuf + d.toString()).slice(-3000); });
            py.on('close', (code) => {
                if (code === 0 && Array.isArray(completeFiles)) {
                    resolve(completeFiles);
                } else {
                    reject(new Error(`tg_mtproto_upload exited ${code}: ${errBuf.slice(-600)}`));
                }
            });
            py.on('error', reject);
        });

        const uploadSec = Number(((Date.now() - tUpStart) / 1000).toFixed(2));
        const uploadMbps = Number((((downloadedBytes * 8) / Math.max(0.1, uploadSec)) / 1e6).toFixed(2));
        const uploadMBs = Number(((downloadedBytes / (1024 * 1024)) / Math.max(0.1, uploadSec)).toFixed(2));

        const summary = {
            targetDir,
            uploadedFiles: uploadedRecords,
            stats: {
                filesCount: uploadedRecords.length,
                totalBytes: downloadedBytes,
                totalGiB: Number((downloadedBytes / (1024 * 1024 * 1024)).toFixed(3)),
                downloadSec,
                downloadMBs,
                downloadMbps,
                uploadSec,
                uploadMBs,
                uploadMbps
            }
        };

        fs.writeFileSync(outReportPath, JSON.stringify(summary, null, 2), 'utf8');

        return {
            outputPath: outReportPath,
            outputFileName: 'tgcloud_transfer_result.json',
            meta: summary
        };
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
    }
}

module.exports = { processTorrentToTgCloud };
