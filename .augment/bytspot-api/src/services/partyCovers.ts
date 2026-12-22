import { TRPCError } from '@trpc/server';
import { BufferSource, Input, MP4 } from 'mediabunny';
import { config } from '../config';
import { db } from '../lib/db';

export function partyMediaUrl(id: string): string {
  return `${config.publicApiUrl}/media/parties/${encodeURIComponent(id)}`;
}

export const posterSelect = {
  where: { kind: { in: ['cover', 'thumbnail'] } }, select: { id: true, kind: true },
};

type Media = { id: string; kind: string };
export function posterURL(media: Media[]) {
  const poster = media.find(m => m.kind === 'thumbnail') ?? media.find(m => m.kind === 'cover');
  return poster && partyMediaUrl(poster.id);
}

export async function partyCovers(ids: string[]) {
  const result = new Map<string, { coverURL: string | null; thumbnailURL?: string; motionURL?: string }>();
  if (!ids.length) return result;
  const rows = await db.partyMedia.findMany({
    where: { partyId: { in: ids }, kind: { in: ['cover', 'thumbnail', 'motion'] } },
    select: { id: true, partyId: true, kind: true },
  });
  for (const row of rows) {
    const cover = result.get(row.partyId) ?? { coverURL: null };
    const url = partyMediaUrl(row.id);
    if (row.kind === 'thumbnail') cover.thumbnailURL = url;
    else if (row.kind === 'motion') cover.motionURL = url;
    else if (row.kind === 'cover') cover.coverURL = url;
    result.set(row.partyId, cover);
  }
  return result;
}

export async function parseMotionCover(base64: string) {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > 7_500_000) throw new TRPCError({ code: 'PAYLOAD_TOO_LARGE', message: 'Motion Cover must be 7.5 MB or smaller.' });
  const input = new Input({ source: new BufferSource(bytes), formats: [MP4] });
  try {
    const tracks = await input.getTracks();
    const video = await input.getPrimaryVideoTrack();
    if (bytes.toString('base64') === base64 && video && await video.getCodec() === 'avc'
      && tracks.every(track => track === video || track.isAudioTrack())
      && await video.getDisplayWidth() <= 1280 && await video.getDisplayHeight() <= 1280) {
      const duration = await video.computeDuration();
      if (duration >= 5 && duration <= 15 && await input.computeDuration() <= 15) return bytes;
    }
  } catch {
    // Unreadable containers get the same response as unsupported tracks.
  } finally {
    input.dispose();
  }
  throw new TRPCError({ code: 'BAD_REQUEST', message: 'Choose a 5–15 second H.264 MP4 Motion Cover up to 720p.' });
}
