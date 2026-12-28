"""Keeps yt-dlp running so Skipper doesn't wait for it to start up for every song.

Skipper starts yt-dlp once with this add-on and the address "skipper:serve". It then sends
one JSON request per line and gets one JSON answer per line back, matched up by "id".
"""
import itertools
import json
import os
import queue
import sys
import threading
import time

from yt_dlp import YoutubeDL
from yt_dlp.extractor.common import InfoExtractor

WORKERS = 3


class Log:
    """Keeps yt-dlp's messages away from the answers, and remembers the last error."""

    def __init__(self):
        self.start()

    def start(self):
        self.last, self.steps, self.began = '', [], time.monotonic()

    def debug(self, message):
        self.steps.append([round(time.monotonic() - self.began, 2), str(message)[:120]])

    info = warning = debug

    def error(self, message):
        self.last = message


class Worker(threading.Thread):
    def __init__(self, params, jobs, answer):
        super().__init__(daemon=True)
        self.params, self.jobs, self.answer = params, jobs, answer
        self.tools = {}

    def tool(self, kind):
        """A yt-dlp set up for one kind of job, kept so its connections stay open."""
        if kind not in self.tools:
            log = Log()
            changes = {'extract_flat': True} if kind == 'search' else {
                'format': 'bestaudio[acodec=opus][protocol=https]/bestaudio[protocol=https]', 'noplaylist': True}
            if kind == 'song':
                # yt-dlp normally asks YouTube for two versions of a song. One is enough, and this one starts sooner.
                args = self.params.get('extractor_args') or {}
                changes['extractor_args'] = {**args, 'youtube': {**args.get('youtube', {}), 'player_client': ['visionos']}}
            self.tools[kind] = log, YoutubeDL({**self.params, **changes, 'logger': log, 'quiet': True, 'ignoreerrors': False})
        return self.tools[kind]

    def look_up(self, job, log, ydl):
        try:
            return ydl.extract_info(job['what'], download=False)
        except Exception as error:
            # Some videos only exist in the other version. If YouTube wants proof of being human, asking again won't help.
            if job['do'] != 'song' or 'not a bot' in str(log.last or error).lower():
                raise
            log, ydl = self.tool('song, both versions')
            log.start()
            return ydl.extract_info(job['what'], download=False)

    def run(self):
        for kind in ('search', 'song', 'song, both versions'):
            self.tool(kind)
        while True:
            _, _, job = self.jobs.get()
            log, ydl = self.tool(job['do'])
            log.start()
            try:
                info = self.look_up(job, log, ydl)
                if job['do'] == 'search':
                    keys = ('id', 'title', 'channel', 'uploader', 'duration', 'url', 'live_status')
                    result = {'entries': [{k: e.get(k) for k in keys} for e in info.get('entries') or [] if e]}
                else:
                    keys = ('url', 'http_headers', 'duration', 'is_live', 'available_at', 'filesize', 'acodec',
                            'id', 'title', 'channel', 'uploader', 'thumbnail')
                    result = {k: info.get(k) for k in keys}
                if job.get('detail'):
                    result['steps'] = log.steps
                self.answer({'id': job['id'], 'ok': result})
            except BaseException as error:  # one bad song must never stop the helper
                self.answer({'id': job['id'], 'error': str(log.last or error)[:500]})


class SkipperServeIE(InfoExtractor):
    _VALID_URL = r'skipper:serve$'
    IE_DESC = False

    def _real_extract(self, url):
        out, lock, order, jobs = sys.stdout.buffer, threading.Lock(), itertools.count(), queue.PriorityQueue()

        def answer(message):
            with lock:
                out.write(json.dumps(message).encode() + b'\n')
                out.flush()

        for _ in range(WORKERS):
            Worker(self._downloader.params, jobs, answer).start()
        answer({'ready': True})
        for line in sys.stdin.buffer:
            job = json.loads(line)
            jobs.put((job.get('rank', 0), next(order), job))
        os._exit(0)  # Skipper closed
