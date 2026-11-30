#!/usr/bin/env python3
"""
High-speed MTProto uploader & torrent inspector for GitHub Cloud Beast -> Telegram Cloud.
Uses Pyrogram + TgCrypto with in-memory bot authorization (2GB limit, multi-worker TCP).
"""

import argparse
import asyncio
import html
import inspect
import json
import os
import subprocess
import sys
import time

# Ensure an active event loop exists prior to importing Pyrogram on Python 3.12+/3.14+
_MAIN_LOOP = asyncio.new_event_loop()
asyncio.set_event_loop(_MAIN_LOOP)

import pyrogram.utils
# Support large negative 64-bit Telegram channel IDs
pyrogram.utils.MIN_CHANNEL_ID = -1009999999999999
pyrogram.utils.MAX_CHANNEL_ID = -1000000000000

from pyrogram import Client
from pyrogram.enums import ParseMode
from pyrogram.errors import FloodWait


def bdecode(data: bytes, idx: int = 0):
    c = data[idx:idx + 1]
    if c == b'i':
        end = data.index(b'e', idx)
        return int(data[idx + 1:end]), end + 1
    if c == b'l':
        res = []
        idx += 1
        while data[idx:idx + 1] != b'e':
            v, idx = bdecode(data, idx)
            res.append(v)
        return res, idx + 1
    if c == b'd':
        res = {}
        idx += 1
        while data[idx:idx + 1] != b'e':
            k, idx = bdecode(data, idx)
            v, idx = bdecode(data, idx)
            res[k] = v
        return res, idx + 1
    colon = data.index(b':', idx)
    length = int(data[idx:colon])
    start = colon + 1
    return data[start:start + length], start + length


def inspect_torrent(torrent_path: str):
    with open(torrent_path, 'rb') as f:
        meta, _ = bdecode(f.read())
    info = meta[b'info']
    name = info[b'name'].decode('utf-8', 'replace')
    files = info.get(b'files')
    out = []
    if files:
        for i, fl in enumerate(files, 1):
            parts = [p.decode('utf-8', 'replace') for p in fl[b'path']]
            rel_path = os.path.join(name, *parts)
            out.append({
                "index": i,
                "name": parts[-1],
                "relPath": rel_path,
                "size": int(fl[b'length'])
            })
    else:
        out.append({
            "index": 1,
            "name": name,
            "relPath": name,
            "size": int(info[b'length'])
        })
    return {"torrentName": name, "files": out}


def detect_media_type(filename: str) -> str:
    ext = os.path.splitext(filename)[1].lower().lstrip('.')
    if ext in ('mp4', 'mkv', 'avi', 'mov', 'webm', 'm4v', 'flv', '3gp'):
        return 'video'
    if ext in ('mp3', 'wav', 'flac', 'm4a', 'aac', 'ogg', 'opus'):
        return 'audio'
    if ext in ('jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'):
        return 'photo'
    return 'document'


def probe_video_and_thumb(file_path: str, thumb_path: str):
    width, height, duration = 0, 0, 0
    try:
        out = subprocess.check_output([
            'ffprobe', '-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height:format=duration',
            '-of', 'json', file_path
        ], stderr=subprocess.DEVNULL, timeout=30).decode('utf-8', 'replace')
        data = json.loads(out)
        streams = data.get('streams') or []
        if streams:
            width = int(streams[0].get('width') or 0)
            height = int(streams[0].get('height') or 0)
        fmt = data.get('format') or {}
        if fmt.get('duration'):
            duration = int(float(fmt['duration']))
    except Exception:
        pass

    seek_sec = max(2, min(30, duration // 10 if duration > 20 else 5))
    try:
        subprocess.run([
            'ffmpeg', '-y', '-ss', str(seek_sec), '-i', file_path,
            '-vframes', '1', '-vf', 'scale=320:-2', '-q:v', '4', thumb_path
        ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=45)
        if not os.path.exists(thumb_path) or os.path.getsize(thumb_path) == 0:
            thumb_path = None
    except Exception:
        thumb_path = None

    return width, height, duration, thumb_path


async def upload_batch(manifest_path: str):
    api_id = int(os.environ['TG_API_ID'])
    api_hash = os.environ['TG_API_HASH']
    bot_token = os.environ['TG_BOT_TOKEN']
    channel_id = int(os.environ['TG_STORAGE_CHANNEL_ID'])

    with open(manifest_path, 'r', encoding='utf-8') as f:
        manifest = json.load(f)

    items = manifest['files']
    target_dir = manifest.get('targetDir', '')

    client_kwargs = {
        "name": f"gh_cloud_up_{os.getpid()}",
        "api_id": api_id,
        "api_hash": api_hash,
        "bot_token": bot_token,
        "in_memory": True,
        "no_updates": True,
        "workers": 8,
    }
    try:
        sig = inspect.signature(Client.__init__)
        if "max_concurrent_transmissions" in sig.parameters:
            client_kwargs["max_concurrent_transmissions"] = 8
    except Exception:
        pass

    app = Client(**client_kwargs)
    await app.start()

    results = []
    try:
        total_files = len(items)
        for idx, item in enumerate(items, 1):
            fpath = item['localPath']
            fname = item.get('filename') or os.path.basename(fpath)
            fsize = os.path.getsize(fpath)
            mtype = detect_media_type(fname)
            caption = f"<b>{html.escape(fname)}</b>"

            thumb_path = f"{fpath}.thumb.jpg"
            width, height, duration = 0, 0, 0
            if mtype == 'video':
                width, height, duration, thumb_path = probe_video_and_thumb(fpath, thumb_path)
            else:
                thumb_path = None

            t_file_start = time.time()
            last_emit = [0.0]

            async def on_prog(current, total):
                now = time.time()
                if now - last_emit[0] < 1.5 and current < total:
                    return
                last_emit[0] = now
                elapsed = max(0.05, now - t_file_start)
                bps = current / elapsed
                pct = min(100, int((current * 100) / max(1, total)))
                print(json.dumps({
                    "type": "progress",
                    "fileIndex": idx,
                    "totalFiles": total_files,
                    "filename": fname,
                    "percent": pct,
                    "uploadedBytes": current,
                    "totalBytes": total,
                    "speedMBs": round(bps / (1024 * 1024), 2),
                    "speedMbps": round((bps * 8) / 1e6, 2)
                }), flush=True)

            msg = None
            while msg is None:
                try:
                    if mtype == 'video':
                        msg = await app.send_video(
                            chat_id=channel_id,
                            video=fpath,
                            caption=caption,
                            parse_mode=ParseMode.HTML,
                            file_name=fname,
                            duration=duration,
                            width=width,
                            height=height,
                            thumb=thumb_path,
                            supports_streaming=True,
                            progress=on_prog
                        )
                    elif mtype == 'audio':
                        msg = await app.send_audio(
                            chat_id=channel_id,
                            audio=fpath,
                            caption=caption,
                            parse_mode=ParseMode.HTML,
                            file_name=fname,
                            progress=on_prog
                        )
                    else:
                        msg = await app.send_document(
                            chat_id=channel_id,
                            document=fpath,
                            caption=caption,
                            parse_mode=ParseMode.HTML,
                            file_name=fname,
                            force_document=True,
                            progress=on_prog
                        )
                except FloodWait as fw:
                    wait_s = int(getattr(fw, 'value', 5)) + 2
                    print(json.dumps({"type": "floodwait", "seconds": wait_s, "filename": fname}), flush=True)
                    await asyncio.sleep(wait_s)

            upload_sec = max(0.05, time.time() - t_file_start)
            media = msg.video or msg.document or msg.audio or (msg.photo[-1] if msg.photo else None)
            file_id = getattr(media, 'file_id', None) if media else None
            file_unique_id = getattr(media, 'file_unique_id', None) if media else None

            rec = {
                "filename": fname,
                "target_dir": target_dir,
                "size": fsize,
                "media_type": mtype,
                "channel_msg_id": int(msg.id),
                "file_id": file_id,
                "file_unique_id": file_unique_id,
                "caption": fname,
                "uploadSec": round(upload_sec, 2),
                "uploadMbps": round(((fsize * 8) / upload_sec) / 1e6, 2)
            }
            results.append(rec)
            print(json.dumps({"type": "file_done", "fileIndex": idx, "totalFiles": total_files, "record": rec}), flush=True)

            # Free disk space immediately after each successful Telegram upload
            if thumb_path and os.path.exists(thumb_path):
                try:
                    os.unlink(thumb_path)
                except Exception:
                    pass
            if item.get('deleteAfterUpload') and os.path.exists(fpath):
                try:
                    os.unlink(fpath)
                except Exception:
                    pass
    finally:
        await app.stop()

    print(json.dumps({"type": "complete", "files": results}), flush=True)


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='cmd', required=True)
    p_insp = sub.add_parser('inspect')
    p_insp.add_argument('torrent')
    p_up = sub.add_parser('upload')
    p_up.add_argument('manifest')

    args = parser.parse_args()
    if args.cmd == 'inspect':
        print(json.dumps(inspect_torrent(args.torrent), ensure_ascii=False))
    elif args.cmd == 'upload':
        _MAIN_LOOP.run_until_complete(upload_batch(args.manifest))


if __name__ == '__main__':
    main()
