/**
 * Pass-through proxy for camera stills and HLS video, so the browser only
 * ever talks to this server. Nothing is written to disk or cached: every
 * response is marked no-store and streamed straight through.
 *
 * Only cameras from the current Caltrans list can be requested, and only
 * files inside that camera's own stream folder.
 */
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { cameraLinks } from './sources/cameras.ts';

const ID_RE = /^d\d{1,2}-[A-Za-z0-9_.-]{1,120}$/;
const FILE_RE = /^[A-Za-z0-9_.-]{1,120}\.(m3u8|ts|aac|m4s|mp4)$/;
const MAX_IMAGE = 4 * 1024 * 1024;
const MAX_SEGMENT = 32 * 1024 * 1024;
const MAX_PLAYLIST = 256 * 1024;

const VIDEO_TYPES: Record<string, string> = {
  m3u8: 'application/vnd.apple.mpegurl',
  ts: 'video/mp2t',
  aac: 'audio/aac',
  m4s: 'video/iso.segment',
  mp4: 'video/mp4',
};

/** Abort the upstream request if the browser goes away or it takes too long. */
function upstreamSignal(req: FastifyRequest, ms: number): AbortSignal {
  const ctl = new AbortController();
  req.raw.once('close', () => ctl.abort());
  return AbortSignal.any([ctl.signal, AbortSignal.timeout(ms)]);
}

function tooBig(res: Response, max: number): boolean {
  const len = Number(res.headers.get('content-length'));
  return Number.isFinite(len) && len > max;
}

/**
 * HLS playlists must only point at files in the same folder. Relative names
 * pass as they are; anything else (other hosts, other folders) is refused.
 */
function checkPlaylist(text: string, base: URL): string | null {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) {
      if (/URI="/i.test(line)) return null; // keys, maps, alternate renditions: not expected here
      out.push(line);
      continue;
    }
    let name = line;
    if (/^https?:/i.test(line)) {
      const u = new URL(line);
      if (u.origin !== base.origin || new URL('./', u).pathname !== base.pathname) return null;
      name = u.pathname.split('/').at(-1)!;
    }
    if (!FILE_RE.test(name)) return null;
    out.push(name);
  }
  return out.join('\n') + '\n';
}

export function registerCameraProxy(app: FastifyInstance, userAgent: string): void {
  const headers = { 'User-Agent': userAgent };

  app.get<{ Params: { id: string } }>('/api/cameras/:id/image', async (req, reply) => {
    const cam = ID_RE.test(req.params.id) ? cameraLinks.get(req.params.id) : undefined;
    if (!cam) return reply.code(404).send({ error: 'unknown camera' });
    let res: Response;
    try {
      res = await fetch(cam.image, { headers, signal: upstreamSignal(req, 20_000), redirect: 'error' });
    } catch {
      return reply.code(502).send({ error: 'camera unreachable' });
    }
    const type = res.headers.get('content-type') ?? '';
    if (!res.ok || !type.startsWith('image/') || !res.body || tooBig(res, MAX_IMAGE)) {
      await res.body?.cancel().catch(() => {});
      return reply.code(502).send({ error: `camera image unavailable (${res.status})` });
    }
    return sendStream(reply, res, type);
  });

  app.get<{ Params: { id: string; file: string } }>('/api/cameras/:id/video/:file', async (req, reply) => {
    const cam = ID_RE.test(req.params.id) ? cameraLinks.get(req.params.id) : undefined;
    const file = req.params.file;
    if (!cam?.streamBase || !FILE_RE.test(file)) return reply.code(404).send({ error: 'unknown stream' });
    const ext = file.split('.').at(-1)!;
    const url = new URL(file, cam.streamBase);

    let res: Response;
    try {
      res = await fetch(url, { headers, signal: upstreamSignal(req, 30_000), redirect: 'error' });
    } catch {
      return reply.code(502).send({ error: 'stream unreachable' });
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      return reply.code(res.status === 404 ? 404 : 502).send({ error: `stream unavailable (${res.status})` });
    }

    if (ext === 'm3u8') {
      if (tooBig(res, MAX_PLAYLIST)) {
        await res.body.cancel().catch(() => {});
        return reply.code(502).send({ error: 'playlist too large' });
      }
      const checked = checkPlaylist(await res.text(), cam.streamBase);
      if (!checked) return reply.code(502).send({ error: 'unexpected playlist' });
      return reply.header('Cache-Control', 'no-store').type(VIDEO_TYPES.m3u8).send(checked);
    }
    if (tooBig(res, MAX_SEGMENT)) {
      await res.body.cancel().catch(() => {});
      return reply.code(502).send({ error: 'segment too large' });
    }
    return sendStream(reply, res, VIDEO_TYPES[ext]);
  });
}

function sendStream(reply: FastifyReply, res: Response, type: string) {
  const len = res.headers.get('content-length');
  if (len) reply.header('Content-Length', len);
  return reply
    .header('Cache-Control', 'no-store')
    .type(type)
    .send(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream));
}

