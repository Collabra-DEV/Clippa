"""Gemini highlights + FFmpeg exports. Temporary jobs; Supabase saves settings."""
import asyncio, base64, json, logging, math, os, secrets, shutil, tempfile, time
from pathlib import Path
from collections import defaultdict
import httpx
from fastapi import FastAPI, UploadFile, File, Form, Request, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

app = FastAPI()
ROOT = Path(__file__).parent
jobs = {}
rates = defaultdict(list)
busy = False
MAX_BYTES = 200 * 1024 * 1024
ANALYSIS_MAX_BYTES = 12 * 1024 * 1024
RATE_WINDOW = 24 * 3600
TTL = 3600
WORKER_THREADS = max(1, min(4, int(os.getenv("FFMPEG_THREADS", "2"))))
VERSION = "clips-captions-1"
logger = logging.getLogger(__name__)
CAPTION_STYLES = {
    "bold": "FontSize=24,Bold=1,Outline=2,MarginV=28",
    "clean": "FontSize=20,Outline=1,MarginV=28",
    "word": "FontSize=24,Bold=1,Outline=2,MarginV=28",
}

async def command(*args):
    p = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(p.communicate(), 600)
    except asyncio.TimeoutError:
        p.kill()
        await p.communicate()
        raise ValueError('Video processing timed out. Try a shorter video.')
    if p.returncode:
        raise ValueError('Unable to process this video. Try a standard MP4 file.')
    return out

async def encode(args, duration, callback):
    """Read FFmpeg media timestamps while stderr is drained independently."""
    p = await asyncio.create_subprocess_exec(
        'ffmpeg', '-y', '-nostdin', '-loglevel', 'error',
        '-progress', 'pipe:1', '-stats_period', '0.5', *args,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    errors = asyncio.create_task(p.stderr.read())
    async def watch():
        while line := await p.stdout.readline():
            text = line.decode(errors='replace').strip()
            if text.startswith('out_time_us='):
                try:
                    seconds = float(text.split('=', 1)[1]) / 1_000_000
                    callback(min(1.0, max(0.0, seconds / duration)))
                except ValueError:
                    pass
        await p.wait()
    try:
        await asyncio.wait_for(watch(), 600)
        await errors
        if p.returncode:
            raise ValueError('Unable to process this video. Try a standard MP4 file.')
        callback(1.0)
    except BaseException:
        if p.returncode is None:
            p.kill()
            await p.wait()
        await errors
        raise

def mark_stage(j, stage, message, total_seconds):
    j.update(stage=stage, message=message, stage_started=time.time(),
             stage_progress=0.0, stage_expected=total_seconds)

def media_progress(j, fraction):
    j['stage_progress'] = max(j.get('stage_progress', 0), fraction)
    elapsed = time.time() - j['stage_started']
    if fraction > 0.02 and elapsed > 1:
        j['stage_expected'] = elapsed / fraction

def public_job(j):
    elapsed = time.time() - j['created']
    stage = j.get('stage', 'prepare')
    fraction = j.get('stage_progress', 0)
    weights = {'prepare': (20, 40), 'analyze': (60, 0), 'cut': (65, 34)}
    base, span = weights.get(stage, (20, 0))
    eta = None
    if stage in ('prepare', 'cut') and fraction > 0.02:
        remaining = max(0, j['stage_expected'] - (time.time() - j['stage_started']))
        eta = remaining + (90 + j.get('cut_estimate', 60) if stage == 'prepare' else 0)
    elif stage == 'analyze':
        remaining = 90 - (time.time() - j['stage_started'])
        if remaining > 0:
            eta = remaining + j.get('cut_estimate', 60)
    progress = round(base + span * fraction)
    if j['status'] == 'ready':progress, eta = 100, 0
    return {k:j[k] for k in ('status','message','clips') if k in j} | {
