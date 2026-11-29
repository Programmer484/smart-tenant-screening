import { NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { createServiceClient } from '@/lib/supabase/service';
import { recordWhisperUsage, resolveLandlordForProperty } from '@/lib/usage-recorder';

// Reject anything that can't plausibly be a short spoken answer.
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10MB
// Plausible bounds for a single transcription request (seconds).
const MIN_DURATION_SECONDS = 0.5;
const MAX_DURATION_SECONDS = 15 * 60; // 15 minutes
// Rough fallback when Whisper doesn't return a duration: assume ~16 kB/s
// (typical Opus/WebM voice bitrate). Only used as a last resort.
const ESTIMATED_BYTES_PER_SECOND = 16 * 1024;

function cookieName(propertyId: string) {
  return `st_session_${propertyId}`;
}

function clampDuration(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return MIN_DURATION_SECONDS;
  return Math.min(MAX_DURATION_SECONDS, Math.max(MIN_DURATION_SECONDS, seconds));
}

export async function POST(req: Request) {
  try {
    const formData = await req.formData();
    const file = formData.get('file') as Blob | null;
    const propertyId = (formData.get('propertyId') as string | null) || null;

    if (!file) {
      return NextResponse.json({ error: 'No audio file provided' }, { status: 400 });
    }

    // ── Ownership check: caller must hold a valid session cookie for a real
    // property, same pattern as /api/session DELETE. This prevents anonymous
    // abuse of the (paid) Whisper endpoint.
    if (!propertyId) {
      return NextResponse.json({ error: 'propertyId is required' }, { status: 400 });
    }
    const jar = await cookies();
    const sid = jar.get(cookieName(propertyId))?.value ?? null;
    if (!sid) {
      return NextResponse.json({ error: 'No session cookie' }, { status: 403 });
    }
    const db = createServiceClient();
    const sesRes = await db
      .from('sessions')
      .select('id')
      .eq('id', sid)
      .eq('property_id', propertyId)
      .maybeSingle();
    if (sesRes.error) {
      return NextResponse.json({ error: 'Failed to verify session' }, { status: 500 });
    }
    if (!sesRes.data) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    // ── Input validation: size + content type, before touching Whisper.
    if (file.size > MAX_FILE_BYTES) {
      return NextResponse.json({ error: 'Audio file too large' }, { status: 413 });
    }
    if (file.size === 0) {
      return NextResponse.json({ error: 'Empty audio file' }, { status: 400 });
    }
    if (file.type && !file.type.startsWith('audio/') && !file.type.startsWith('video/webm')) {
      // Browsers record voice as audio/webm; some report the container as video/webm.
      return NextResponse.json({ error: 'Unsupported content type' }, { status: 415 });
    }

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      console.error('OPENAI_API_KEY is missing');
      return NextResponse.json({ error: 'OpenAI API key not configured' }, { status: 500 });
    }

    const openaiFormData = new FormData();
    openaiFormData.append('file', file, 'audio.webm');
    openaiFormData.append('model', 'whisper-1');
    // verbose_json returns a server-authoritative `duration` we can bill from.
    openaiFormData.append('response_format', 'verbose_json');

    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
      },
      body: openaiFormData,
    });

    const data = await response.json();
    if (!response.ok) {
      console.error('OpenAI API error:', data);
      throw new Error(data.error?.message || 'Failed to transcribe');
    }

    // ── Billing duration is derived server-side. Prefer Whisper's own duration;
    // otherwise estimate from file size. Never trust a client-supplied value.
    const whisperDuration = typeof data.duration === 'number' ? data.duration : null;
    const estimatedDuration = file.size / ESTIMATED_BYTES_PER_SECOND;
    const billableSeconds = clampDuration(whisperDuration ?? estimatedDuration);

    const landlordId = await resolveLandlordForProperty(propertyId);
    if (landlordId) {
      void recordWhisperUsage({
        userId: landlordId,
        propertyId,
        audioSeconds: billableSeconds,
      });
    }

    return NextResponse.json({ text: data.text });
  } catch (error) {
    console.error('Transcription error:', error);
    return NextResponse.json({ error: 'Transcription failed' }, { status: 500 });
  }
}
