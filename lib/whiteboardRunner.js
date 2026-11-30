'use strict';

const fs = require('fs');
const path = require('path');
const { execFile, spawn } = require('child_process');
const util = require('util');
const { chromium } = require('playwright-core');

const execFilePromise = util.promisify(execFile);
const TEMP_DIR = '/tmp/ares_work';

function findChromeExecutable() {
    const candidates = [
        process.env.CHROME_BIN,
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser'
    ].filter(Boolean);
    for (const p of candidates) {
        if (fs.existsSync(p)) return p;
    }
    return undefined; // Let playwright-core resolve its own downloaded chromium if present
}

function runFfmpeg(args) {
    return new Promise((resolve, reject) => {
        const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let errBuf = '';
        ff.stderr.on('data', d => { errBuf += d.toString().slice(-2000); });
        ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${errBuf.slice(-400)}`)));
        ff.on('error', reject);
    });
}

async function renderChunk({
    chunkIndex,
    startFrame,
    endFrame,
    fps,
    crf,
    preset,
    quality,
    gop,
    htmlUrl,
    timeline,
    chunkMp4Path,
    chromePath,
    onChunkFrames
}) {
    const browser = await chromium.launch({
        executablePath: chromePath,
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu']
    });

    try {
        const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
        await page.goto(htmlUrl, { waitUntil: 'load' });
        await page.waitForFunction(() => window.__MATHJAX_READY__ === true, { timeout: 30000 });

        const merrors = await page.evaluate(() => document.querySelectorAll('mjx-merror, [data-mml-node="merror"]').length);
        if (merrors > 0) throw new Error(`Chunk ${chunkIndex}: found ${merrors} MathJax rendering error(s)`);

        await page.evaluate((tl) => window.setTimeline(tl), timeline);

        // Warm up pen smoothing state slightly before chunk start for seamless boundary stitching
        const warmupStart = Math.max(0, startFrame - 12);
        for (let w = warmupStart; w < startFrame; w++) {
            await page.evaluate((ts) => window.renderAtTime(ts), w / fps);
        }

        const ff = spawn('ffmpeg', [
            '-y',
            '-f', 'image2pipe',
            '-vcodec', 'mjpeg',
            '-r', String(fps),
            '-i', 'pipe:0',
            '-c:v', 'libx264',
            '-preset', preset,
            '-crf', String(crf),
            '-g', String(gop || 250),
            '-pix_fmt', 'yuv420p',
            '-threads', '1',
            chunkMp4Path
        ], { stdio: ['pipe', 'ignore', 'pipe'] });

        let ffErr = '';
        ff.stderr.on('data', d => { ffErr += d.toString().slice(-1500); });

        const ffClosed = new Promise((resolve, reject) => {
            ff.on('close', code => code === 0 ? resolve() : reject(new Error(`Chunk ${chunkIndex} ffmpeg ${code}: ${ffErr.slice(-300)}`)));
            ff.on('error', reject);
        });

        let reported = 0;
        for (let f = startFrame; f < endFrame; f++) {
            await page.evaluate((ts) => window.renderAtTime(ts), f / fps);
            const buf = await page.screenshot({ type: 'jpeg', quality });
            if (!ff.stdin.write(buf)) {
                await new Promise(r => ff.stdin.once('drain', r));
            }
            const doneHere = f - startFrame + 1;
            if (doneHere - reported >= 30 || f === endFrame - 1) {
                onChunkFrames(doneHere - reported);
                reported = doneHere;
            }
        }
        ff.stdin.end();
        await ffClosed;
        return chunkMp4Path;
    } finally {
        try { await browser.close(); } catch (_) {}
    }
}

async function processWhiteboardRender(job, localInPath, onProgress) {
    if (!localInPath || !fs.existsSync(localInPath)) {
        throw new Error('Whiteboard bundle archive is missing.');
    }

    const workDir = path.join(TEMP_DIR, `wb_${job.id}`);
    const outMp4 = path.join(TEMP_DIR, `wb_out_${job.id}.mp4`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
        if (typeof onProgress === 'function') {
            await onProgress({ stage: '📦 Extracting whiteboard bundle...', percent: 12 });
        }
        await execFilePromise('tar', ['-xzf', localInPath, '-C', workDir]);

        const htmlPath = path.join(workDir, 'board.html');
        const timelinePath = path.join(workDir, 'timeline.json');
        const audioCandidates = ['full_narration.mp3', 'full_narration.m4a', 'full_narration.wav', 'audio.mp3', 'audio.wav']
            .map(n => path.join(workDir, n))
            .filter(p => fs.existsSync(p));

        if (!fs.existsSync(htmlPath) || !fs.existsSync(timelinePath) || audioCandidates.length === 0) {
            throw new Error('Whiteboard bundle missing board.html, timeline.json, or audio file.');
        }

        const audioPath = audioCandidates[0];
        const timeline = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
        const fps = Math.max(15, Math.min(60, Number(job.fps) || 30));
        const crf = Number(job.crf) || 20;
        const preset = job.preset || 'fast';
        const quality = Number(job.quality) || 91;
        const gop = Math.max(1, Number(job.gop) || 250);
        const totalFrames = Math.ceil(timeline.total_duration * fps);
        const workers = Math.min(4, Math.max(1, Number(job.workers) || 4));
        const chromePath = findChromeExecutable();

        const tRenderStart = Date.now();
        if (typeof onProgress === 'function') {
            await onProgress({
                stage: `🎨 Rendering ${totalFrames} frames across ${workers} parallel Chromium workers (${fps}fps)...`,
                percent: 16
            });
        }

        let framesDone = 0;
        let lastReportMs = Date.now();
        const onChunkFrames = (delta) => {
            framesDone += delta;
            const now = Date.now();
            if (typeof onProgress === 'function' && (now - lastReportMs >= 2500 || framesDone >= totalFrames)) {
                lastReportMs = now;
                const elapsedSec = Math.max(1, (now - tRenderStart) / 1000);
                const combinedFps = (framesDone / elapsedSec).toFixed(1);
                const pct = Math.min(92, 16 + Math.round((framesDone / totalFrames) * 76));
                onProgress({
                    stage: `🎨 Cloud 4-Worker Render: ${framesDone}/${totalFrames} frames (${combinedFps} fps)`,
                    percent: pct,
                    speed: `${(Number(combinedFps) / fps).toFixed(2)}x`
                }).catch(() => {});
            }
        };

        const chunkPaths = [];
        const tasks = [];
        for (let i = 0; i < workers; i++) {
            const startFrame = Math.floor((i * totalFrames) / workers);
            const endFrame = Math.floor(((i + 1) * totalFrames) / workers);
            const chunkMp4Path = path.join(workDir, `chunk_${i}.mp4`);
            chunkPaths.push(chunkMp4Path);
            tasks.push(renderChunk({
                chunkIndex: i,
                startFrame,
                endFrame,
                fps,
                crf,
                preset,
                quality,
                gop,
                htmlUrl: 'file://' + htmlPath,
                timeline,
                chunkMp4Path,
                chromePath,
                onChunkFrames
            }));
        }

        await Promise.all(tasks);
        const renderSec = ((Date.now() - tRenderStart) / 1000).toFixed(2);

        if (typeof onProgress === 'function') {
            await onProgress({ stage: '🎬 Stitching 4 parallel chunks + syncing audio...', percent: 94 });
        }

        const concatListPath = path.join(workDir, 'chunks.txt');
        fs.writeFileSync(concatListPath, chunkPaths.map(p => `file '${p}'`).join('\n'), 'utf8');

        const tMuxStart = Date.now();
        await runFfmpeg([
            '-y',
            '-f', 'concat',
            '-safe', '0',
            '-i', concatListPath,
            '-i', audioPath,
            '-c:v', 'copy',
            '-c:a', 'aac',
            '-b:a', '128k',
            '-shortest',
            '-movflags', '+faststart',
            outMp4
        ]);
        const muxSec = ((Date.now() - tMuxStart) / 1000).toFixed(2);

        return {
            outputPath: outMp4,
            outputFileName: job.outputFileName || 'whiteboard_cloud.mp4',
            meta: {
                totalFrames,
                fps,
                workers,
                chromePath: chromePath || 'playwright-default',
                parallelRenderSec: Number(renderSec),
                muxSec: Number(muxSec),
                effectiveFps: Number((totalFrames / Number(renderSec)).toFixed(1))
            }
        };
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
    }
}

module.exports = { processWhiteboardRender };
